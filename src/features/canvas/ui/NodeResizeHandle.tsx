import { NodeResizeControl } from '@xyflow/react';

type NodeResizeHandleProps = {
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
};

const DEFAULT_MIN_WIDTH = 160;
const DEFAULT_MIN_HEIGHT = 100;
const DEFAULT_MAX_WIDTH = 1400;
const DEFAULT_MAX_HEIGHT = 1400;

/**
 * 缩放热区共用的外观: 透明、无边框、无内边距, 默认隐藏, 鼠标压上去才显形。
 * 保持"只有右下角一个小三角"的视觉语言 —— 右边框 / 下边框是隐形的整条热区,
 * 只是把可拖拉的范围从"一个角"扩到"整条边"。
 */
const RESIZE_CONTROL_BASE_CLASS =
  '!min-h-0 !min-w-0 !rounded-none !border-0 !bg-transparent !p-0 !opacity-0 transition-opacity duration-100 hover:!opacity-100 focus-within:!opacity-100';

/** 边框提示条: 只做视觉提示, 不吃指针事件。 */
const EDGE_HINT_CLASS = 'pointer-events-none absolute rounded-full bg-white/35 transition-colors';

export function NodeResizeHandle({
  minWidth = DEFAULT_MIN_WIDTH,
  minHeight = DEFAULT_MIN_HEIGHT,
  maxWidth = DEFAULT_MAX_WIDTH,
  maxHeight = DEFAULT_MAX_HEIGHT,
}: NodeResizeHandleProps) {
  const bounds = { minWidth, minHeight, maxWidth, maxHeight };

  return (
    <>
      {/*
        右边框: **上下两段**, 中间空出 56px 给连线圆点(上下各让 28px)。
        
        原来是一条铺满整边的热区, 结果和右侧中点那个 `source` Handle 完全重叠 ——
        想拉一条线出去, pointerdown 先被 resize 热区吃掉, 节点被拉宽了、线没连上。
        连线是高频操作、resize 是低频操作, 冲突时应该让连线赢。

        用两个 control 各管半段而不是「一个 control 加 mask」: 命中测试跟着元素走,
        空出来的那一段是**真的没有元素**, 不存在「透明但要挡」的层级问题。

        定位只用 top + height, **不动基础类的 `translate(-50%, -50%)`**:
        基础类把元素自身中心对齐到 `top`, 所以要覆盖 [0, 50%-28px] 这一段,
        中心放在 `25%-14px`、高度取 `50%-28px` 即可 —— 比「归零 translate 再算 top」
        少一层容易出错的覆盖(Tailwind 的 translate 工具类和 React Flow 用的
        `transform` 不一定同一套实现, 强改会把水平方向的 -50% 一起弄丢)。
      */}
      <NodeResizeControl
        {...bounds}
        position="right"
        resizeDirection="horizontal"
        autoScale={false}
        className={`${RESIZE_CONTROL_BASE_CLASS} !top-[calc(25%_-_14px)] !h-[calc(50%_-_28px)] !w-2`}
      >
        <div className={`${EDGE_HINT_CLASS} left-1/2 top-1/2 h-6 w-[3px] -translate-x-1/2 -translate-y-1/2`} />
      </NodeResizeControl>
      <NodeResizeControl
        {...bounds}
        position="right"
        resizeDirection="horizontal"
        autoScale={false}
        className={`${RESIZE_CONTROL_BASE_CLASS} !top-[calc(75%_+_14px)] !h-[calc(50%_-_28px)] !w-2`}
      >
        <div className={`${EDGE_HINT_CLASS} left-1/2 top-1/2 h-6 w-[3px] -translate-x-1/2 -translate-y-1/2`} />
      </NodeResizeControl>

      {/*
        下边框: 只改高度。同理, `left: 50%` + `translate: -50% -50%` 让它横向居中,
        宽度铺满整条底边后正好覆盖 [0, W]。
      */}
      <NodeResizeControl
        {...bounds}
        position="bottom"
        resizeDirection="vertical"
        autoScale={false}
        className={`${RESIZE_CONTROL_BASE_CLASS} !left-1/2 !h-2 !w-full`}
      >
        <div className={`${EDGE_HINT_CLASS} left-1/2 top-1/2 h-[3px] w-10 -translate-x-1/2 -translate-y-1/2`} />
      </NodeResizeControl>

      {/* 右下角: 同时改宽高(保持原有行为)。 */}
      <NodeResizeControl
        {...bounds}
        position="bottom-right"
        className={`${RESIZE_CONTROL_BASE_CLASS} !h-5 !w-5`}
      >
        <div className="pointer-events-none absolute bottom-0 right-0 h-3 w-3 border-b border-r border-white/35 transition-colors hover:border-accent" />
      </NodeResizeControl>
    </>
  );
}
