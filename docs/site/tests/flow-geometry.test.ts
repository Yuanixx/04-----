/**
 * 流程图几何计算测试（网格尺寸/坐标 clamp）。
 */
import { describe, expect, it } from 'vitest';
import { flowGeometry } from '../src/components/flow-diagram';
import type { FlowJson } from '../src/lib/types';

function flow(overrides: Partial<FlowJson>): FlowJson {
  return {
    diagram_type: 'workflow',
    meta: { title: '测试', subtitle: 't' },
    nodes: [],
    ...overrides,
  } as FlowJson;
}

describe('flowGeometry', () => {
  it('workflow 布局：行数由 lane 数决定，列数由 col 决定', () => {
    const geometry = flowGeometry(
      flow({
        lanes: [
          { id: 'a', label: 'A' },
          { id: 'b', label: 'B' },
        ],
        nodes: [{ id: 'n1', lane: 'b', col: 3, label: 'N1' }],
      }),
    );
    expect(geometry.isData).toBe(false);
    expect(geometry.nRows).toBe(2);
    expect(geometry.nCols).toBe(4);
  });

  it('dataflow 布局：行数由 row 决定，列数由 stages 决定', () => {
    const geometry = flowGeometry(
      flow({
        diagram_type: 'dataflow',
        stages: [{ label: 's1' }, { label: 's2' }],
        nodes: [{ id: 'n1', stage: 1, row: 2, label: 'N1' }],
      }),
    );
    expect(geometry.isData).toBe(true);
    expect(geometry.nCols).toBe(2);
    expect(geometry.nRows).toBe(3);
  });

  it('超大坐标 clamp 到网格上限', () => {
    const geometry = flowGeometry(flow({ nodes: [{ id: 'n1', col: 9999, label: 'N1' }] }));
    expect(geometry.nCols).toBe(64);
  });

  it('空节点时最小网格 1×1', () => {
    const geometry = flowGeometry(flow({}));
    expect(geometry.nCols).toBe(1);
    expect(geometry.nRows).toBe(1);
    expect(geometry.width).toBeGreaterThan(0);
    expect(geometry.height).toBeGreaterThan(0);
  });
});
