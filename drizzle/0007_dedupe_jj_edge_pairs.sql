DELETE FROM jj_edges
WHERE id NOT IN (
  SELECT MIN(id) FROM jj_edges
  GROUP BY
    project_id,
    MIN(from_node_id, to_node_id),
    MAX(from_node_id, to_node_id)
);
