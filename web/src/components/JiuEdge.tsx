import { memo } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  getSmoothStepPath,
  getStraightPath,
  type EdgeProps,
} from "@xyflow/react";

/* 自定义连线：恒定线宽（non-scaling-stroke）缩多小都看得清；
   三种走向（曲线/折线/直线，借鉴 litegraph 连线走向）+ 标签
   （借鉴 xyflow EdgeLabelRenderer 示例）+ 流动动画开关。 */
export const JiuEdge = memo(function JiuEdge(props: EdgeProps) {
  const data = (props.data ?? {}) as { pathType?: string; animated?: boolean };
  const params = {
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    sourcePosition: props.sourcePosition,
    targetX: props.targetX,
    targetY: props.targetY,
    targetPosition: props.targetPosition,
  };
  const [path, labelX, labelY] =
    data.pathType === "step"
      ? getSmoothStepPath(params)
      : data.pathType === "straight"
        ? getStraightPath(params)
        : getBezierPath(params);
  return (
    <>
      <BaseEdge
        path={path}
        markerEnd={props.markerEnd}
        style={{
          stroke: props.selected ? "#ffb020" : "#ff7a1a",
          strokeWidth: props.selected ? 3.5 : 2.5,
          vectorEffect: "non-scaling-stroke",
          ...(data.animated
            ? { strokeDasharray: "7 6", animation: "jiu-edge-flow 1s linear infinite" }
            : {}),
        }}
      />
      {typeof props.label === "string" && props.label && (
        <EdgeLabelRenderer>
          <div
            className="jiu-edge-label nodrag nopan"
            style={{ transform: `translate(-50%,-50%) translate(${labelX}px,${labelY}px)` }}
          >
            {props.label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});
