import { memo } from "react";
import { BaseEdge, getBezierPath, type EdgeProps } from "@xyflow/react";

/* 自定义连线：vector-effect=non-scaling-stroke 恒定线宽，
   缩多小都看得清；箭头由 markerEnd 提供（App 里统一设置）。 */
export const JiuEdge = memo(function JiuEdge(props: EdgeProps) {
  const [path] = getBezierPath({
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    sourcePosition: props.sourcePosition,
    targetX: props.targetX,
    targetY: props.targetY,
    targetPosition: props.targetPosition,
  });
  return (
    <BaseEdge
      path={path}
      markerEnd={props.markerEnd}
      style={{
        stroke: props.selected ? "#ffb020" : "#ff7a1a",
        strokeWidth: props.selected ? 3.5 : 2.5,
        vectorEffect: "non-scaling-stroke",
      }}
    />
  );
});
