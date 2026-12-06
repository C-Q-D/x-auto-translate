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

const MIN_SCROLL_BETWEEN_BATCHES = 80;

function isLiveTarget({ article, textEl }: StandbyTarget): boolean {
  return article.isConnected && textEl.isConnected;
}

export function computeTailWindowSize(batchLimit: number): number {
  return batchLimit >= 8 ? 4 : batchLimit >= 4 ? 3 : Math.max(1, batchLimit - 1);
}

export class BatchScheduler {
  private nextBatchSize: number;
  private batchLimit: number;
  private batchNumber = 1;
  private members: Array<{ tweetId: string; article: Element | null }> = [];
  private readonly memberIndexByTweetId = new Map<string, number>();
  private firstMemberArticle: WeakRef<Element> | undefined;
  private standby: StandbyItem[] = [];
  private readonly standbyByTweetId = new Map<string, StandbyItem>();
  private standbyTweetIdByArticle = new WeakMap<Element, string>();
  private readonly currentlyIntersecting = new Set<Element>();
  private suppressedElements = new WeakSet<Element>();
  private hasScrolledSinceReset = false;
  private firstBatchScrollReleased = false;
  private lastScrollY: number | undefined;
  private lastUnlockScrollY: number | undefined;
  private pendingUnlock = false;

  constructor(initialBatchSize: number, initialScrollY?: number) {
    this.nextBatchSize = initialBatchSize;
    this.batchLimit = initialBatchSize;
    this.lastScrollY = initialScrollY;
    this.lastUnlockScrollY = initialScrollY;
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
    let foundDisconnected = false;
    for (const item of this.standby) {
      for (const target of item.targets) {
        if (!isLiveTarget(target)) {
          foundDisconnected = true;
          break;
        }
      }
      if (foundDisconnected) break;
    }
    if (!foundDisconnected) return;

    let nextIndex = 0;
    for (const item of this.standby) {
      let nextTargetIndex = 0;
      for (const target of item.targets) {
        if (isLiveTarget(target)) item.targets[nextTargetIndex++] = target;
      }
      item.targets.length = nextTargetIndex;
      if (item.targets.length > 0) {
        this.standby[nextIndex++] = item;
      } else {
        this.standbyByTweetId.delete(item.tweetId);
      }
    }
    this.standby.length = nextIndex;
  }

  snapshotSuppressedIntersecting(): void {
    for (const article of this.currentlyIntersecting) {
      if (article.isConnected) this.suppressedElements.add(article);
    }
  }

  syncMemberArticle(tweetId: string, article: Element): void {
    const index = this.memberIndexByTweetId.get(tweetId);
    if (index === undefined) return;
    const member = this.members[index];
    const previous = index === 0 ? this.firstMemberArticle?.deref() : member.article;
    if (previous !== article) {
      if (previous) this.currentlyIntersecting.delete(previous);
      if (index === 0) this.firstMemberArticle = new WeakRef(article);
    }
    if (index >= this.getTailStart() && article.isConnected) member.article = article;
  }

  isStandbyArticle(article: Element, tweetId?: string): boolean {
    const standbyId = this.standbyTweetIdByArticle.get(article);
    if (standbyId === undefined || (tweetId !== undefined && standbyId !== tweetId) || !article.isConnected) return false;
    const item = this.standbyByTweetId.get(standbyId);
    if (!item) return false;
    for (const target of item.targets) {
      if (target.article === article && target.textEl.isConnected) return true;
    }
    return false;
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
    this.firstMemberArticle = undefined;
    this.batchLimit = this.nextBatchSize;
    this.batchNumber += 1;
    this.pendingUnlock = false;
    this.firstBatchScrollReleased = true;
  }

  private addMember(tweetId: string, article: Element): void {
    if (this.members.length === 0) this.firstMemberArticle = new WeakRef(article);
    this.memberIndexByTweetId.set(tweetId, this.members.length);
    this.members.push({ tweetId, article });
    this.pruneMemberArticles();
  }

  private getTailStart(): number {
    return Math.max(0, this.members.length - computeTailWindowSize(this.batchLimit));
  }

  private pruneMemberArticles(): void {
    const tailStart = this.getTailStart();
    if (tailStart > 0) this.members[tailStart - 1].article = null;
    for (let index = tailStart; index < this.members.length; index += 1) {
      const member = this.members[index];
      if (member.article && !member.article.isConnected) member.article = null;
    }
  }

  registerMiss(
    tweetId: string,
    article: Element,
    textEl: HTMLElement,
    source: SourceFingerprint,
    deferNewMembers = false,
  ): { action: 'admit' | 'standby'; consumedQuota: boolean; openedNewBatch: boolean } {
    this.pruneDisconnectedStandby();
    if (this.isCurrentBatchMember(tweetId)) {
      this.syncMemberArticle(tweetId, article);
      return { action: 'admit', consumedQuota: false, openedNewBatch: false };
    }

    const openedNewBatch = this.pendingUnlock && this.isCurrentBatchFull();
    if (openedNewBatch) this.openNextBatch();
    if (!deferNewMembers && !this.isCurrentBatchFull()) {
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
    this.pruneMemberArticles();
    if (!this.isCurrentBatchFull() || this.pendingUnlock) return false;
    const laterScroll = fromScrollEvent && (this.batchNumber >= 2 || this.firstBatchScrollReleased);
    if (laterScroll && this.lastScrollY !== undefined && this.lastUnlockScrollY !== undefined &&
      this.lastScrollY - this.lastUnlockScrollY < MIN_SCROLL_BETWEEN_BATCHES) return false;
    this.pruneDisconnectedStandby();

    const tailStart = this.getTailStart();
    let anyLiveTail = false;
    let visibleTail = false;
    let freshTail = false;
    for (let index = tailStart; index < this.members.length; index += 1) {
      const { article } = this.members[index];
      if (!article) continue;
      anyLiveTail = true;
      if (!this.currentlyIntersecting.has(article)) continue;
      visibleTail = true;
      if (!this.suppressedElements.has(article)) freshTail = true;
    }

    let visibleStandby = false;
    let freshStandby = false;
    for (const article of this.currentlyIntersecting) {
      if (!this.isStandbyArticle(article)) continue;
      visibleStandby = true;
      if (!this.suppressedElements.has(article)) {
        freshStandby = true;
        break;
      }
    }

    if (laterScroll) return visibleTail || visibleStandby;

    if (!anyLiveTail && visibleStandby) return true;

    const first = this.firstMemberArticle?.deref();
    if (this.batchNumber === 1 && !this.hasScrolledSinceReset &&
      (tailStart === 0 || this.batchLimit <= 4 || (first && this.currentlyIntersecting.has(first)))) return false;

    return (this.hasScrolledSinceReset && freshStandby) || (fromScrollEvent ? visibleTail || visibleStandby : freshTail);
  }

  takeStandby(limit: number): StandbyItem[] {
    this.pruneDisconnectedStandby();
    const items = this.standby.splice(0, limit);
    for (const item of items) this.standbyByTweetId.delete(item.tweetId);
    return items;
  }

  unlockNextBatch(tryAdmit?: TryAdmit): UnlockResult {
    this.pruneDisconnectedStandby();
    this.lastUnlockScrollY = this.lastScrollY;
    this.firstBatchScrollReleased = true;
    if (this.standby.length === 0) {
      this.pendingUnlock = true;
      return { unlocked: true, openedNewBatch: false };
    }

    this.openNextBatch();
    while (tryAdmit && !this.isCurrentBatchFull() && this.standby.length > 0) {
      const item = this.standby.shift()!;
      this.standbyByTweetId.delete(item.tweetId);
      if (tryAdmit(item)) {
        const firstLiveTarget = item.targets.find(isLiveTarget);
        if (firstLiveTarget) this.addMember(item.tweetId, firstLiveTarget.article);
      }
    }
    this.snapshotSuppressedIntersecting();
    return { unlocked: true, openedNewBatch: true };
  }

  handleIntersectionChanges(
    entries: ReadonlyArray<{ target: Element; isIntersecting: boolean; tweetId?: string | null }>,
    tryAdmit?: TryAdmit,
  ): UnlockResult {
    this.pruneDisconnectedIntersecting();
    for (const { target, isIntersecting, tweetId } of entries) {
      if (isIntersecting && target.isConnected) {
        if (tweetId !== undefined && this.standbyTweetIdByArticle.get(target) !== tweetId) {
          this.standbyTweetIdByArticle.delete(target);
        }
        this.currentlyIntersecting.add(target);
      } else if (!isIntersecting) {
        this.currentlyIntersecting.delete(target);
        this.suppressedElements.delete(target);
      }
    }
    return this.shouldUnlock(false) ? this.unlockNextBatch(tryAdmit) : { unlocked: false, openedNewBatch: false };
  }

  handleScroll(scrollY: number | undefined, tryAdmit?: TryAdmit): UnlockResult {
    const movedDown = scrollY === undefined || (Number.isFinite(scrollY) && scrollY > (this.lastScrollY ?? 0));
    if (scrollY === undefined || Number.isFinite(scrollY)) this.lastScrollY = scrollY;
    if (movedDown) this.hasScrolledSinceReset = true;
    if (movedDown && this.isCurrentBatchFull()) {
      if (this.shouldUnlock(true)) return this.unlockNextBatch(tryAdmit);
    } else {
      this.pruneDisconnectedIntersecting();
      this.pruneMemberArticles();
    }
    return { unlocked: false, openedNewBatch: false };
  }

  setNextBatchSize(nextSize: number): void {
    this.nextBatchSize = nextSize;
    if (this.members.length === 0) this.batchLimit = nextSize;
  }

  reset(scrollY?: number): void {
    this.members = [];
    this.memberIndexByTweetId.clear();
    this.firstMemberArticle = undefined;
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
    this.lastUnlockScrollY = scrollY;
    this.pendingUnlock = false;
  }
}
