import type { SourceFingerprint } from '../shared/cache.ts';

export interface StandbyTarget {
  article: Element;
  textEl: HTMLElement;
  source: SourceFingerprint;
}

export interface StandbyItem {
  tweetId: string;
  targets: StandbyTarget[];
}

export interface BatchSchedulerSnapshot {
  readonly batchSize: number;
  readonly currentBatchLimit: number;
  readonly currentBatchUsed: number;
  readonly standbyCount: number;
  readonly batchNumber: number;
  readonly pendingUnlock: boolean;
}

interface UnlockResult {
  unlocked: boolean;
  openedNewBatch: boolean;
}

type TryAdmit = (item: StandbyItem) => boolean;

export function computeTailWindowSize(batchLimit: number): number {
  return batchLimit >= 8 ? 4 : batchLimit >= 4 ? 3 : Math.max(1, batchLimit - 1);
}

export class BatchScheduler {
  private nextBatchSize: number;
  private batchLimit: number;
  private batchNumber = 1;
  private members: Array<{ tweetId: string; article: Element }> = [];
  private readonly memberIndexByTweetId = new Map<string, number>();
  private standby: StandbyItem[] = [];
  private readonly standbyByTweetId = new Map<string, StandbyItem>();
  private standbyTweetIdByArticle = new WeakMap<Element, string>();
  private readonly currentlyIntersecting = new Set<Element>();
  private suppressedElements = new WeakSet<Element>();
  private hasScrolledSinceReset = false;
  private firstBatchScrollReleased = false;
  private lastScrollY: number | undefined;
  private pendingUnlock = false;

  constructor(initialBatchSize: number, initialScrollY?: number) {
    this.nextBatchSize = initialBatchSize;
    this.batchLimit = initialBatchSize;
    this.lastScrollY = initialScrollY;
  }

  get currentBatchLimit(): number {
    return this.batchLimit;
  }

  private pruneDisconnectedIntersecting(): void {
    for (const article of this.currentlyIntersecting) {
      if (!article.isConnected) this.currentlyIntersecting.delete(article);
    }
  }

  private pruneDisconnectedStandby(): void {
    let nextIndex = 0;
    for (const item of this.standby) {
      item.targets = item.targets.filter(({ article, textEl }) => article.isConnected && textEl.isConnected);
      if (item.targets.length > 0) {
        this.standby[nextIndex++] = item;
      } else {
        this.standbyByTweetId.delete(item.tweetId);
      }
    }
    this.standby.length = nextIndex;
  }

  private snapshotSuppressedIntersecting(): void {
    for (const article of this.currentlyIntersecting) {
      if (article.isConnected) this.suppressedElements.add(article);
    }
  }

  syncMemberArticle(tweetId: string, article: Element): void {
    const index = this.memberIndexByTweetId.get(tweetId);
    if (index === undefined) return;
    const member = this.members[index];
    if (member.article !== article) {
      this.currentlyIntersecting.delete(member.article);
      member.article = article;
    }
  }

  isStandbyArticle(article: Element): boolean {
    const tweetId = this.standbyTweetIdByArticle.get(article);
    return tweetId !== undefined && article.isConnected &&
      (this.standbyByTweetId.get(tweetId)?.targets.some((target) => target.article === article && target.textEl.isConnected) ?? false);
  }

  isCurrentBatchMember(tweetId: string): boolean {
    return this.memberIndexByTweetId.has(tweetId);
  }

  isCurrentBatchFull(): boolean {
    return this.members.length >= this.batchLimit;
  }

  getSnapshot(): BatchSchedulerSnapshot {
    return {
      batchSize: this.nextBatchSize,
      currentBatchLimit: this.batchLimit,
      currentBatchUsed: this.members.length,
      standbyCount: this.standby.length,
      batchNumber: this.batchNumber,
      pendingUnlock: this.pendingUnlock,
    };
  }

  private openNextBatch(): void {
    this.members = [];
    this.memberIndexByTweetId.clear();
    this.batchLimit = this.nextBatchSize;
    this.batchNumber += 1;
    this.pendingUnlock = false;
    this.firstBatchScrollReleased = true;
  }

  private addMember(tweetId: string, article: Element): void {
    this.memberIndexByTweetId.set(tweetId, this.members.length);
    this.members.push({ tweetId, article });
  }

  registerMiss(
    tweetId: string,
    article: Element,
    textEl: HTMLElement,
    source: SourceFingerprint,
  ): { action: 'admit' | 'standby'; consumedQuota: boolean; openedNewBatch: boolean } {
    this.pruneDisconnectedStandby();
    if (this.isCurrentBatchMember(tweetId)) {
      this.syncMemberArticle(tweetId, article);
      return { action: 'admit', consumedQuota: false, openedNewBatch: false };
    }

    const openedNewBatch = this.pendingUnlock && this.isCurrentBatchFull();
    if (openedNewBatch) this.openNextBatch();
    if (!this.isCurrentBatchFull()) {
      this.addMember(tweetId, article);
      if (this.isCurrentBatchFull()) this.snapshotSuppressedIntersecting();
      return { action: 'admit', consumedQuota: true, openedNewBatch };
    }

    const target = { article, textEl, source };
    const existing = this.standbyByTweetId.get(tweetId);
    if (existing) {
      const index = existing.targets.findIndex((entry) => entry.article === article);
      if (index === -1) existing.targets.push(target);
      else existing.targets[index] = target;
    } else {
      const item = { tweetId, targets: [target] };
      this.standby.push(item);
      this.standbyByTweetId.set(tweetId, item);
    }
    this.standbyTweetIdByArticle.set(article, tweetId);
    return { action: 'standby', consumedQuota: false, openedNewBatch: false };
  }

  shouldUnlock(fromScrollEvent: boolean): boolean {
    this.pruneDisconnectedIntersecting();
    this.pruneDisconnectedStandby();
    if (!this.isCurrentBatchFull() || this.pendingUnlock) return false;

    const tailStart = Math.max(0, this.members.length - computeTailWindowSize(this.batchLimit));
    const tailMembers = this.members.slice(tailStart);
    if (tailMembers.length > 0 && tailMembers.every(({ article }) => !article.isConnected) &&
      [...this.currentlyIntersecting].some((article) => this.isStandbyArticle(article))) return true;

    if (this.batchNumber === 1 && !this.hasScrolledSinceReset &&
      (tailStart === 0 || this.batchLimit <= 4 || this.currentlyIntersecting.has(this.members[0].article))) return false;

    if (this.hasScrolledSinceReset && [...this.currentlyIntersecting].some((article) =>
      this.isStandbyArticle(article) && !this.suppressedElements.has(article))) return true;

    if (fromScrollEvent) {
      if (this.batchNumber !== 1 || this.firstBatchScrollReleased) return false;
      if (!tailMembers.some(({ article }) => article.isConnected && this.currentlyIntersecting.has(article))) return false;
      this.firstBatchScrollReleased = true;
      return true;
    }

    return tailMembers.some(({ article }) => article.isConnected &&
      this.currentlyIntersecting.has(article) && !this.suppressedElements.has(article));
  }

  unlockNextBatch(tryAdmit: TryAdmit): UnlockResult {
    this.pruneDisconnectedStandby();
    if (this.standby.length === 0) {
      this.pendingUnlock = true;
      return { unlocked: true, openedNewBatch: false };
    }

    this.openNextBatch();
    while (!this.isCurrentBatchFull() && this.standby.length > 0) {
      const item = this.standby.shift()!;
      this.standbyByTweetId.delete(item.tweetId);
      if (tryAdmit(item)) {
        const firstLiveTarget = item.targets.find(({ article, textEl }) => article.isConnected && textEl.isConnected);
        if (firstLiveTarget) this.addMember(item.tweetId, firstLiveTarget.article);
      }
    }
    this.snapshotSuppressedIntersecting();
    return { unlocked: true, openedNewBatch: true };
  }

  handleIntersectionChanges(
    entries: ReadonlyArray<{ target: Element; isIntersecting: boolean }>,
    tryAdmit: TryAdmit,
  ): UnlockResult {
    this.pruneDisconnectedIntersecting();
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting && target.isConnected) {
        this.currentlyIntersecting.add(target);
      } else if (!isIntersecting) {
        this.currentlyIntersecting.delete(target);
        this.suppressedElements.delete(target);
      }
    }
    return this.shouldUnlock(false) ? this.unlockNextBatch(tryAdmit) : { unlocked: false, openedNewBatch: false };
  }

  handleScroll(scrollY: number | undefined, tryAdmit: TryAdmit): UnlockResult {
    this.pruneDisconnectedIntersecting();
    if (typeof scrollY === 'number' && Number.isFinite(scrollY)) {
      if (scrollY > (this.lastScrollY ?? 0)) this.hasScrolledSinceReset = true;
      this.lastScrollY = scrollY;
    } else if (scrollY === undefined) {
      this.hasScrolledSinceReset = true;
    }
    return this.hasScrolledSinceReset && this.shouldUnlock(true)
      ? this.unlockNextBatch(tryAdmit)
      : { unlocked: false, openedNewBatch: false };
  }

  setNextBatchSize(nextSize: number): void {
    this.nextBatchSize = nextSize;
    if (this.members.length === 0) this.batchLimit = nextSize;
  }

  reset(scrollY?: number): void {
    this.members = [];
    this.memberIndexByTweetId.clear();
    this.standby = [];
    this.standbyByTweetId.clear();
    this.standbyTweetIdByArticle = new WeakMap();
    this.currentlyIntersecting.clear();
    this.suppressedElements = new WeakSet();
    this.batchNumber = 1;
    this.batchLimit = this.nextBatchSize;
    this.hasScrolledSinceReset = false;
    this.firstBatchScrollReleased = false;
    this.lastScrollY = scrollY;
    this.pendingUnlock = false;
  }
}
