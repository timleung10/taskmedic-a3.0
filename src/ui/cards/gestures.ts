import { applySwipeTransitionForProperty, prefersReducedMotion } from "./animations";

const ACTION_WIDTH = 148;
const LONG_PRESS_MS = 460;
const HORIZONTAL_SLOP = 10;
const REORDER_FLIP_MS = 220;

export type CardGestureHandlers = {
  enableReorder: boolean;
  onLongPressToggle: (id: string) => void;
  onReorder: (orderedIds: string[]) => void;
};

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("[data-drag-handle='true']")) return false;
  return Boolean(target.closest("button,input,select,textarea,a,label,[data-no-gesture='true']"));
}

function setTranslateX(surface: HTMLElement, x: number, animate: boolean): void {
  const isIOS = document.documentElement.classList.contains("platform-ios");
  applySwipeTransitionForProperty(surface, animate, isIOS ? "left" : "transform");
  if (isIOS) {
    surface.style.left = `${x}px`;
    surface.style.transform = "";
  } else {
    surface.style.transform = `translateX(${x}px)`;
    surface.style.left = "0px";
  }
  surface.dataset.swipeOpen = x < 0 ? "true" : "false";
  surface.dataset.swiping = x < 0 ? "true" : "false";
  const shell = surface.closest(".tm-card-shell") as HTMLElement | null;
  if (shell) shell.style.setProperty("--swipe-reveal", `${Math.max(0, -x)}px`);
}

function closeOtherOpenCards(root: HTMLElement, keepId: string): void {
  root.querySelectorAll<HTMLElement>(".tm-card-surface[data-swipe-open='true']").forEach((node) => {
    const id = node.dataset.cardId ?? "";
    if (id && id !== keepId) setTranslateX(node, 0, true);
  });
}

function getOrderedIds(root: HTMLElement): string[] {
  const ids: string[] = [];
  root.querySelectorAll<HTMLElement>(".tm-card-surface").forEach((node) => {
    const id = node.dataset.cardId ?? "";
    if (id) ids.push(id);
  });
  return ids;
}

function findInsertBefore(root: HTMLElement, dragShell: HTMLElement, pointerY: number): HTMLElement | null {
  const shells = Array.from(root.querySelectorAll<HTMLElement>(".tm-card-shell")).filter((x) => x !== dragShell);
  for (const shell of shells) {
    const rect = shell.getBoundingClientRect();
    if (pointerY < rect.top + rect.height / 2) return shell;
  }
  return null;
}

function getShellRects(root: HTMLElement): Map<HTMLElement, DOMRect> {
  const rects = new Map<HTMLElement, DOMRect>();
  root.querySelectorAll<HTMLElement>(".tm-card-shell").forEach((shell) => {
    rects.set(shell, shell.getBoundingClientRect());
  });
  return rects;
}

function playFlip(root: HTMLElement, firstRects: Map<HTMLElement, DOMRect>, dragShell: HTMLElement): void {
  if (prefersReducedMotion()) return;
  root.querySelectorAll<HTMLElement>(".tm-card-shell").forEach((shell) => {
    if (shell === dragShell) return;
    const first = firstRects.get(shell);
    if (!first) return;
    const last = shell.getBoundingClientRect();
    const dy = first.top - last.top;
    if (Math.abs(dy) < 0.5) return;

    shell.style.transition = "none";
    shell.style.transform = `translateY(${dy}px)`;
    shell.dataset.flipAnimating = "true";
    shell.getBoundingClientRect();
    shell.style.transition = `transform ${REORDER_FLIP_MS}ms ease-out`;
    shell.style.transform = "translateY(0)";
    window.setTimeout(() => {
      shell.style.transition = "";
      shell.style.transform = "";
      delete shell.dataset.flipAnimating;
    }, REORDER_FLIP_MS + 20);
  });
}

export function bindCardGestures(root: HTMLElement, handlers: CardGestureHandlers): () => void {
  const cleanups: Array<() => void> = [];
  const cards = Array.from(root.querySelectorAll<HTMLElement>(".tm-card-surface"));
  const lockScroll = () => {
    document.body.dataset.reorderActive = "true";
  };
  const unlockScroll = () => {
    delete document.body.dataset.reorderActive;
  };

  const onTouchMoveBlock = (e: TouchEvent) => {
    if (document.body.dataset.reorderActive === "true") e.preventDefault();
  };
  document.addEventListener("touchmove", onTouchMoveBlock, { passive: false });
  cleanups.push(() => {
    document.removeEventListener("touchmove", onTouchMoveBlock);
    unlockScroll();
  });

  cards.forEach((surface) => {
    const id = surface.dataset.cardId ?? "";
    if (!id) return;

    const shell = surface.closest(".tm-card-shell") as HTMLElement | null;
    if (!shell) return;

    let pointerId = -1;
    let startX = 0;
    let startY = 0;
    let offsetStart = 0;
    let currentOffset = 0;
    let swiping = false;
    let longPressTriggered = false;
    let dragging = false;
    let dragStartY = 0;
    let longTimer: number | undefined;

    if (handlers.enableReorder) {
      setTranslateX(surface, 0, false);
    }

    const clearTimer = () => {
      if (longTimer !== undefined) {
        window.clearTimeout(longTimer);
        longTimer = undefined;
      }
    };

    const stopDragging = (triggerReorder: boolean) => {
      if (!dragging) return;
      const finalize = () => {
        dragging = false;
        root.dataset.reorderActive = "false";
        unlockScroll();
        shell.classList.remove("is-reordering");
        surface.style.left = "0px";
        surface.style.touchAction = "pan-y";
        surface.style.transition = "";
        surface.style.transform = "";
        if (triggerReorder) handlers.onReorder(getOrderedIds(root));
      };

      if (prefersReducedMotion()) {
        finalize();
        return;
      }

      surface.style.transition = `transform ${REORDER_FLIP_MS}ms ease-out, box-shadow ${REORDER_FLIP_MS}ms ease-out`;
      requestAnimationFrame(() => {
        surface.style.transform = "translateY(0) scale(1)";
      });
      window.setTimeout(finalize, REORDER_FLIP_MS + 20);
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const dragHandlePressed = Boolean(target?.closest("[data-drag-handle='true']"));
      if (isInteractiveTarget(e.target) && !dragHandlePressed) return;
      if (handlers.enableReorder && dragHandlePressed) e.preventDefault();
      pointerId = e.pointerId;
      try {
        surface.setPointerCapture(e.pointerId);
      } catch {}
      startX = e.clientX;
      startY = e.clientY;
      offsetStart = surface.dataset.swipeOpen === "true" ? -ACTION_WIDTH : 0;
      currentOffset = offsetStart;
      swiping = false;
      longPressTriggered = false;
      dragging = false;
      dragStartY = e.clientY;
      clearTimer();
      if (handlers.enableReorder && dragHandlePressed) {
        longPressTriggered = true;
        surface.dataset.ignoreTapUntil = String(Date.now() + 420);
        swiping = false;
        currentOffset = 0;
        setTranslateX(surface, 0, false);
        dragging = true;
        root.dataset.reorderActive = "true";
        lockScroll();
        shell.classList.add("is-reordering");
        surface.style.touchAction = "none";
        return;
      }

      if (!handlers.enableReorder) {
        longTimer = window.setTimeout(() => {
          longPressTriggered = true;
          surface.dataset.ignoreTapUntil = String(Date.now() + 420);
          handlers.onLongPressToggle(id);
        }, LONG_PRESS_MS);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;

      if (dragging) {
        e.preventDefault();
        clearTimer();
        const dy = e.clientY - dragStartY;
        surface.style.transition = "none";
        surface.style.left = "0px";
        surface.style.transform = `translateY(${dy}px) scale(1.01)`;

        const insertBefore = findInsertBefore(root, shell, e.clientY);
        if (insertBefore) {
          if (insertBefore !== shell.nextElementSibling) {
            const firstRects = getShellRects(root);
            root.insertBefore(shell, insertBefore);
            playFlip(root, firstRects, shell);
          }
        } else if (shell !== root.lastElementChild) {
          const firstRects = getShellRects(root);
          root.appendChild(shell);
          playFlip(root, firstRects, shell);
        }
        return;
      }

      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);

      if (!swiping && absDx > HORIZONTAL_SLOP && absDx > absDy) {
        swiping = true;
        clearTimer();
        closeOtherOpenCards(root, id);
      }

      if (!swiping) {
        if (absDy > HORIZONTAL_SLOP && absDy > absDx) clearTimer();
        return;
      }

      e.preventDefault();
      clearTimer();
      const next = Math.max(-ACTION_WIDTH, Math.min(0, offsetStart + dx));
      currentOffset = next;
      setTranslateX(surface, currentOffset, false);
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      try {
        if (surface.hasPointerCapture(e.pointerId)) surface.releasePointerCapture(e.pointerId);
      } catch {}
      pointerId = -1;
      clearTimer();

      if (dragging) {
        stopDragging(true);
        surface.dataset.ignoreTapUntil = String(Date.now() + 280);
        return;
      }

      if (longPressTriggered) return;

      if (!swiping) {
        surface.style.touchAction = "pan-y";
        if (surface.dataset.swipeOpen === "true") {
          const movedX = Math.abs(e.clientX - startX);
          const movedY = Math.abs(e.clientY - startY);
          if (movedX < 8 && movedY < 8) {
            surface.dataset.ignoreTapUntil = String(Date.now() + 280);
            setTranslateX(surface, 0, true);
          }
        }
        return;
      }

      const shouldOpen = currentOffset <= -ACTION_WIDTH * 0.45;
      setTranslateX(surface, shouldOpen ? -ACTION_WIDTH : 0, true);
      surface.dataset.ignoreTapUntil = String(Date.now() + (prefersReducedMotion() ? 0 : 180));
    };

    const onPointerCancel = () => {
      if (pointerId >= 0) {
        try {
          if (surface.hasPointerCapture(pointerId)) surface.releasePointerCapture(pointerId);
        } catch {}
      }
      pointerId = -1;
      clearTimer();
      if (dragging) {
        stopDragging(false);
        return;
      }
      surface.style.touchAction = "pan-y";
      setTranslateX(surface, 0, true);
    };

    const onLostPointerCapture = () => {
      if (!dragging) return;
      pointerId = -1;
      clearTimer();
      stopDragging(false);
    };

    surface.addEventListener("pointerdown", onPointerDown);
    surface.addEventListener("pointermove", onPointerMove, { passive: false });
    surface.addEventListener("pointerup", onPointerUp);
    surface.addEventListener("pointercancel", onPointerCancel);
    surface.addEventListener("lostpointercapture", onLostPointerCapture);
    surface.style.touchAction = "pan-y";

    cleanups.push(() => {
      clearTimer();
      stopDragging(false);
      surface.removeEventListener("pointerdown", onPointerDown);
      surface.removeEventListener("pointermove", onPointerMove);
      surface.removeEventListener("pointerup", onPointerUp);
      surface.removeEventListener("pointercancel", onPointerCancel);
      surface.removeEventListener("lostpointercapture", onLostPointerCapture);
    });
  });

  return () => {
    cleanups.forEach((fn) => fn());
  };
}
