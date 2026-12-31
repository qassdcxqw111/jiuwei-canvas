/* ZoomableImage （图片缩放查看）: the picture inside a full-screen
 * viewer, zoomable every way the owner asked for (2026-11-19 真机
 * 报障： 全屏看图不能放大缩小）:
 *   - phone: two-finger pinch to zoom, one-finger drag to pan once
 *     zoomed, double-tap toggles 1x / 2.5x;
 *   - desktop: mouse wheel zooms toward the cursor, drag pans,
 *     double-click toggles;
 *   - always: visible − / 百分比（复位） / + buttons bottom-centre,
 *     so zoom never depends on a gesture the owner has to guess.
 * Scale clamps to [1, 5]; at 1x the pan snaps back to centre.
 * The wrapper owns all pointer handling with touch-action:none so
 * the browser never hijacks the gesture for page zoom / scroll. */
import {
useEffect,
useRef,
useState,
type MouseEvent as ReactMouseEvent,
type PointerEvent as ReactPointerEvent,
} from "react";

const MIN_SCALE = 1;
const MAX_SCALE = 5;

function clampScale(s: number) {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

export function ZoomableImage({
  src,
  alt,
  onContextMenu,
}: {
  src: string;
  alt: string;
  onContextMenu?: (e: ReactMouseEvent) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const [tx, setTx] = useState(0);
  const [ty, setTy] = useState(0);
  const viewRef = useRef({ scale: 1, tx: 0, ty: 0 });
  const pointersRef = useRef(
    new Map<number, { x: number; y: number }>(),
  );
  const pinchRef = useRef<{
    dist: number;
    midX: number;
    midY: number;
  } | null>(null);
  const dragRef = useRef<{ x: number; y: number } | null>(null);

  /* A new picture always opens fitted, never inheriting the last
   * picture's zoom. */
  useEffect(() => {
    viewRef.current = { scale: 1, tx: 0, ty: 0 };
    setScale(1);
    setTx(0);
    setTy(0);
    pointersRef.current.clear();
    pinchRef.current = null;
    dragRef.current = null;
  }, [src]);

  const apply = (s: number, x: number, y: number) => {
    const ns = clampScale(s);
    let nx = x;
    let ny = y;
    if (ns <= MIN_SCALE) {
      nx = 0;
      ny = 0;
    } else {
      const el = wrapRef.current;
      if (el) {
        const r = el.getBoundingClientRect();
        /* Generous pan clamp: the picture may be dragged until its
         * centre nears the viewport edge, never flung away. */
        const mx = (r.width / 2) * ns;
        const my = (r.height / 2) * ns;
        nx = Math.min(mx, Math.max(-mx, nx));
        ny = Math.min(my, Math.max(-my, ny));
      }
    }
    viewRef.current = { scale: ns, tx: nx, ty: ny };
    setScale(ns);
    setTx(nx);
    setTy(ny);
  };

  /* Zoom keeping the point under (clientX, clientY) stationary. */
  const zoomAt = (clientX: number, clientY: number, next: number) => {
    const el = wrapRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const px = clientX - (r.left + r.width / 2);
    const py = clientY - (r.top + r.height / 2);
    const cur = viewRef.current;
    const ns = clampScale(next);
    const k = ns / cur.scale;
    apply(ns, px - (px - cur.tx) * k, py - (py - cur.ty) * k);
  };

  /* Wheel zoom (desktop): a native listener, because React's
   * onWheel is passive in Chromium and could not preventDefault —
   * without that the page behind would zoom/scroll instead. */
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const cur = viewRef.current.scale;
      zoomAt(e.clientX, e.clientY, cur * (e.deltaY < 0 ? 1.18 : 1 / 1.18));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // zoomAt reads refs only; safe to bind once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPointerDown = (e: ReactPointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = [...pointersRef.current.values()];
    if (pts.length === 2) {
      const [a, b] = pts as [
        { x: number; y: number },
        { x: number; y: number },
      ];
      pinchRef.current = {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
      };
      dragRef.current = null;
    } else if (pts.length === 1) {
      dragRef.current = { x: e.clientX, y: e.clientY };
    }
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = [...pointersRef.current.values()];
    if (pts.length === 2 && pinchRef.current) {
      const [a, b] = pts as [
        { x: number; y: number },
        { x: number; y: number },
      ];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const prev = pinchRef.current;
      if (prev.dist > 0) {
        zoomAt(midX, midY, viewRef.current.scale * (dist / prev.dist));
      }
      /* The midpoint itself moving pans the picture. */
      if (viewRef.current.scale > 1) {
        const cur = viewRef.current;
        apply(cur.scale, cur.tx + (midX - prev.midX), cur.ty + (midY - prev.midY));
      }
      pinchRef.current = { dist, midX, midY };
    } else if (pts.length === 1 && dragRef.current) {
      const dx = e.clientX - dragRef.current.x;
      const dy = e.clientY - dragRef.current.y;
      dragRef.current = { x: e.clientX, y: e.clientY };
      if (viewRef.current.scale > 1) {
        const cur = viewRef.current;
        apply(cur.scale, cur.tx + dx, cur.ty + dy);
      }
    }
  };

  const endPointer = (e: ReactPointerEvent) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (pointersRef.current.size === 0) {
      dragRef.current = null;
    } else if (pointersRef.current.size === 1) {
      const [only] = [...pointersRef.current.values()] as [
        { x: number; y: number },
      ];
      dragRef.current = { x: only.x, y: only.y };
    }
  };

  const onDoubleClick = (e: ReactMouseEvent) => {
    e.preventDefault();
    if (viewRef.current.scale > 1.05) {
      apply(1, 0, 0);
    } else {
      zoomAt(e.clientX, e.clientY, 2.5);
    }
  };

  const btnCls =
    "flex h-10 min-w-10 items-center justify-center rounded-full bg-white/15 px-3 text-base leading-none text-white";

  return (
    <div
      ref={wrapRef}
      className="relative flex h-full w-full items-center justify-center overflow-hidden"
      style={{ touchAction: "none", cursor: scale > 1 ? "grab" : "zoom-in" }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      <img
        src={src}
        alt={alt}
        draggable={false}
        className="max-h-full max-w-full select-none object-contain"
        style={{
          transform: `translate(${tx}px, ${ty}px) scale(${scale})`,
        }}
      />
      {/* Zoom controls: always visible, labelled, usable with one
          tap on the phone and one click on desktop. */}
      <div
        className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-2"
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          aria-label="缩小图片"
          title="缩小"
          disabled={scale <= MIN_SCALE}
          className={`${btnCls} disabled:opacity-40`}
          onClick={() => {
            const el = wrapRef.current;
            if (!el) return;
            const r = el.getBoundingClientRect();
            zoomAt(r.left + r.width / 2, r.top + r.height / 2, scale / 1.4);
          }}
        >
          −
        </button>
        <button
          type="button"
          aria-label="恢复原始大小"
          title="恢复原始大小（1:1 适屏）"
          className={`${btnCls} text-sm tabular-nums`}
          onClick={() => apply(1, 0, 0)}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          aria-label="放大图片"
          title="放大"
          disabled={scale >= MAX_SCALE}
          className={`${btnCls} disabled:opacity-40`}
          onClick={() => {
            const el = wrapRef.current;
            if (!el) return;
            const r = el.getBoundingClientRect();
            zoomAt(r.left + r.width / 2, r.top + r.height / 2, scale * 1.4);
          }}
        >
          +
        </button>
      </div>
    </div>
  );
}
