import { resolveAgentVisual } from './visuals.js';

const BOTTOM_THRESHOLD_PX = 48;
const LIVE_BOTTOM_THRESHOLD_PX = 18;

class ScrollController {
  constructor() {
    this.container = null;
    this.pillEl = null;
    this.onViewportChange = null;
    this.isFollowing = true;
    this.unreadCount = 0;
    this.unreadSenders = [];
    this.sessionPositions = new Map();
    this.programmaticLock = false;
    this.programmaticTargetTop = null;
    this.programmaticTimer = null;
    this.lastScrollTop = 0;
  }

  init({ container, pillEl, onViewportChange, revealLatest, revealMessage, hasLater } = {}) {
    this.revealLatest = revealLatest;
    this.revealMessage = revealMessage;
    this.hasLater = hasLater;
    this.container = container || null;
    this.pillEl = pillEl || null;
    this.onViewportChange = onViewportChange || null;

    if (this.container) {
      this.lastScrollTop = this.container.scrollTop;
      this.container.addEventListener('scroll', () => this.handleScroll(), { passive: true });
    }
    if (this.pillEl) {
      this.pillEl.addEventListener('click', () => {
        this.jumpToBottom(true);
      });
    }
  }

  isAtBottom(threshold = BOTTOM_THRESHOLD_PX) {
    if (!this.container) return true;
    if (this.hasLater?.()) return false;
    const { scrollHeight, scrollTop, clientHeight } = this.container;
    return scrollHeight - scrollTop - clientHeight <= threshold;
  }

  setProgrammaticScrollTop(top) {
    if (!this.container) return;
    this.programmaticLock = true;
    clearTimeout(this.programmaticTimer);
    this.container.scrollTop = Math.max(0, top);
    this.programmaticTargetTop = this.container.scrollTop;
    this.lastScrollTop = this.container.scrollTop;
    this.programmaticTimer = setTimeout(() => {
      this.programmaticLock = false;
      this.programmaticTargetTop = null;
    }, 60);
  }

  scrollToBottom(smooth = false) {
    if (!this.container) return;
    this.isFollowing = true;
    this.unreadCount = 0;
    this.unreadSenders = [];
    this.renderUnreadPill();

    const target = this.container.scrollHeight;
    if (smooth && typeof this.container.scrollTo === 'function') {
      this.programmaticLock = true;
      this.programmaticTargetTop = null;
      clearTimeout(this.programmaticTimer);
      this.container.scrollTo({ top: target, behavior: 'smooth' });
      this.programmaticTimer = setTimeout(() => {
        this.programmaticLock = false;
        this.programmaticTargetTop = null;
        this.lastScrollTop = this.container?.scrollTop ?? 0;
      }, 360);
    } else {
      this.setProgrammaticScrollTop(target);
    }
    this.onViewportChange?.();
  }

  jumpToBottom(smooth = true) {
    this.revealLatest?.();
    this.scrollToBottom(smooth);
  }

  handleScroll() {
    if (!this.container) return;
    const curTop = this.container.scrollTop;
    const movedUp = curTop < this.lastScrollTop - 2;
    this.lastScrollTop = curTop;

    const isProgrammaticMatch =
      this.programmaticLock &&
      (this.programmaticTargetTop === null || Math.abs(curTop - this.programmaticTargetTop) <= 4);

    if (!isProgrammaticMatch) {
      this.programmaticLock = false;
      this.programmaticTargetTop = null;
      if (this.isAtBottom()) {
        if (!this.isFollowing || this.unreadCount > 0) {
          this.isFollowing = true;
          this.unreadCount = 0;
          this.unreadSenders = [];
          this.renderUnreadPill();
        }
      } else if (movedUp || !this.isAtBottom(BOTTOM_THRESHOLD_PX + 24)) {
        this.isFollowing = false;
      }
    }
    this.onViewportChange?.();
  }

  onContentAppended({ isMessage = true, senderId = null, forceFollow = false } = {}) {
    if (!this.container) return;
    if (forceFollow || this.isFollowing) {
      this.scrollToBottom(false);
      return;
    }

    if (isMessage) {
      this.unreadCount += 1;
      if (senderId) {
        const visual = resolveAgentVisual(senderId);
        if (!this.unreadSenders.some((s) => s.id === senderId)) {
          this.unreadSenders.push({ id: senderId, color: visual.color });
          if (this.unreadSenders.length > 4) this.unreadSenders.shift();
        }
      }
      this.renderUnreadPill();
    }
    this.onViewportChange?.();
  }

  renderUnreadPill() {
    if (!this.pillEl) return;
    if (this.isFollowing || this.unreadCount <= 0) {
      this.pillEl.classList.add('hidden');
      return;
    }
    const dotsHtml = this.unreadSenders
      .map((s) => `<span class="unread-dot" style="background:${s.color}"></span>`)
      .join('');
    this.pillEl.innerHTML = `<span class="unread-arrow">↓</span><span>${this.unreadCount} 条新消息</span>${dotsHtml ? `<span class="unread-dots">${dotsHtml}</span>` : ''}`;
    this.pillEl.classList.remove('hidden');
  }

  findTopVisibleAnchor() {
    if (!this.container) return null;
    const containerTop = this.container.scrollTop;
    const cards = this.container.querySelectorAll('[data-msg-seq]:not(.hidden)');
    for (const card of cards) {
      const top = card.offsetTop;
      const height = Math.max(1, card.offsetHeight);
      if (top + height > containerTop + 8) {
        return {
          el: card,
          seq: card.dataset.msgSeq ? Number(card.dataset.msgSeq) : null,
          offsetRatio: (containerTop - top) / height,
          viewportOffset: card.getBoundingClientRect().top - this.container.getBoundingClientRect().top,
        };
      }
    }
    return null;
  }

  saveSessionPosition(sessionId) {
    if (!sessionId || !this.container) return;
    const atBottom = this.isFollowing || this.isAtBottom();
    if (atBottom) {
      this.sessionPositions.set(sessionId, {
        atBottom: true,
        seq: null,
        offsetRatio: 0,
        scrollTop: this.container.scrollTop,
      });
      return;
    }
    const anchor = this.findTopVisibleAnchor();
    this.sessionPositions.set(sessionId, {
      atBottom: false,
      seq: anchor?.seq ?? null,
      offsetRatio: anchor?.offsetRatio ?? 0,
      scrollTop: this.container.scrollTop,
    });
  }

  restoreSessionPosition(sessionId) {
    if (!this.container) return;
    const saved = sessionId ? this.sessionPositions.get(sessionId) : null;
    if (!saved || saved.atBottom) {
      this.scrollToBottom(false);
      return;
    }
    this.isFollowing = false;
    this.unreadCount = 0;
    this.unreadSenders = [];
    this.renderUnreadPill();

    let targetTop = saved.scrollTop;
    if (saved.seq != null) {
      const card = this.container.querySelector(`[data-msg-seq="${saved.seq}"]`);
      if (card) {
        targetTop = card.offsetTop + saved.offsetRatio * Math.max(1, card.offsetHeight);
      }
    }
    this.setProgrammaticScrollTop(targetTop);
    this.onViewportChange?.();
  }

  preserveAnchor(mutator) {
    if (!this.container) {
      mutator();
      return;
    }
    const followNow = this.isFollowing && this.isAtBottom();
    const anchor = followNow ? null : this.findTopVisibleAnchor();
    mutator();
    if (followNow) {
      this.scrollToBottom(false);
    } else if (anchor?.el && anchor.el.isConnected) {
      const nextOffset = anchor.el.getBoundingClientRect().top - this.container.getBoundingClientRect().top;
      const delta = nextOffset - anchor.viewportOffset;
      if (Math.abs(delta) > 0.5) {
        this.setProgrammaticScrollTop(this.container.scrollTop + delta);
      }
    }
    this.onViewportChange?.();
  }

  scrollToElement(targetEl, { highlight = true } = {}) {
    if (!this.container || !targetEl) return;
    const pad = Math.min(84, this.container.clientHeight * 0.18);
    const maxTop = Math.max(0, this.container.scrollHeight - this.container.clientHeight);
    const desired = Math.max(0, Math.min(maxTop, targetEl.offsetTop - pad));
    this.setProgrammaticScrollTop(desired);
    this.isFollowing = this.isAtBottom();
    if (this.isFollowing) {
      this.unreadCount = 0;
      this.unreadSenders = [];
    }
    this.renderUnreadPill();
    this.onViewportChange?.();

    if (highlight) {
      targetEl.classList.remove('minimap-flash');
      // Force reflow so rapid repeated clicks re-trigger the flash animation
      void targetEl.offsetWidth;
      targetEl.classList.add('minimap-flash');
      clearTimeout(targetEl._bsFlashTimer);
      targetEl._bsFlashTimer = setTimeout(() => {
        targetEl.classList.remove('minimap-flash');
      }, 1500);
    }
  }

  bindLiveScrollable(scrollEl) {
    if (!scrollEl || scrollEl._bsScrollProtected) return;
    scrollEl._bsScrollProtected = true;
    scrollEl._bsAutoFollow = true;
    scrollEl._bsProgrammatic = false;
    scrollEl.addEventListener(
      'scroll',
      () => {
        if (scrollEl._bsProgrammatic) return;
        const atBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight <= LIVE_BOTTOM_THRESHOLD_PX;
        scrollEl._bsAutoFollow = atBottom;
      },
      { passive: true },
    );
  }

  followLiveScrollable(scrollEl) {
    if (!scrollEl) return;
    if (scrollEl._bsAutoFollow === false) return;
    scrollEl._bsProgrammatic = true;
    scrollEl.scrollTop = scrollEl.scrollHeight;
    requestAnimationFrame(() => {
      scrollEl._bsProgrammatic = false;
    });
  }
}

export const scrollController = new ScrollController();
