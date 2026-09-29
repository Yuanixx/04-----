import { describe, expect, it } from "vitest";
import { springPage } from "./spring-page";

describe("springPage (Spring Data Page 默认 JSON 序列化模拟)", () => {
  // 测试点：springPage 在空输入下应产出 totalElements=0 的空页元信息。
  // 预置：空内容、total=0；步骤：springPage([], 0, 0, 20)；
  // 预期：totalPages=0、last/first/empty 均 true、numberOfElements=0、offset=0。
  it("空页：totalElements=0 → totalPages=0, last=true, first=true, empty=true", () => {
    const page = springPage([], 0, 0, 20);

    expect(page.content).toEqual([]);
    expect(page.totalElements).toBe(0);
    expect(page.totalPages).toBe(0);
    expect(page.last).toBe(true);
    expect(page.first).toBe(true);
    expect(page.empty).toBe(true);
    expect(page.numberOfElements).toBe(0);
    expect(page.number).toBe(0);
    expect(page.size).toBe(20);
    expect(page.pageable.offset).toBe(0);
  });

  // 测试点：springPage 在首页未取满时应判定 first=true、last=false。
  // 预置：20 条内容、total=25；步骤：springPage(content, 25, 0, 20)；
  // 预期：totalPages=2、numberOfElements=20、pageable 三元组 (0,0,20) 正确。
  it("完整页：page=0, size=20, totalElements=25 → totalPages=2, first=true, last=false", () => {
    const content = Array.from({ length: 20 }, (_, i) => `note-${i}`);
    const page = springPage(content, 25, 0, 20);

    expect(page.totalPages).toBe(2);
    expect(page.last).toBe(false);
    expect(page.first).toBe(true);
    expect(page.empty).toBe(false);
    expect(page.numberOfElements).toBe(content.length);
    expect(page.pageable.offset).toBe(0);
    expect(page.pageable.pageNumber).toBe(0);
    expect(page.pageable.pageSize).toBe(20);
  });

  // 测试点：springPage 在末页（page=1）应判定 first=false、last=true。
  // 预置：5 条内容、total=25、size=20；步骤：springPage(content, 25, 1, 20)；
  // 预期：totalPages=2、numberOfElements=5（实际条数而非 size）、offset=20。
  it("非完整页：page=1 → first=false, last=true, numberOfElements=content.length", () => {
    const content = Array.from({ length: 5 }, (_, i) => `note-${i}`);
    const page = springPage(content, 25, 1, 20);

    expect(page.totalPages).toBe(2);
    expect(page.first).toBe(false);
    expect(page.last).toBe(true);
    expect(page.empty).toBe(false);
    expect(page.numberOfElements).toBe(5);
    expect(page.pageable.offset).toBe(20);
    expect(page.number).toBe(1);
  });

  // 测试点：springPage 在 totalElements 恰等于 size 时应判定单页且 last=true。
  // 预置：20 条内容、total=20；步骤：springPage(content, 20, 0, 20)；
  // 预期：totalPages=1、last=true、first=true（整除边界不产生空尾页）。
  it("恰好整页：totalElements=size → totalPages=1, last=true", () => {
    const content = Array.from({ length: 20 }, (_, i) => `note-${i}`);
    const page = springPage(content, 20, 0, 20);

    expect(page.totalPages).toBe(1);
    expect(page.last).toBe(true);
    expect(page.first).toBe(true);
  });

  // 测试点：springPage 在 size<=0 的退化输入下应安全产出空页而不抛除零错误。
  // 预置：size=0、total=10；步骤：springPage([], 10, 0, 0)；
  // 预期：totalPages=0、last=true、empty=true。
  it("size<=0 → totalPages=0, last=true", () => {
    const page = springPage([], 10, 0, 0);

    expect(page.totalPages).toBe(0);
    expect(page.last).toBe(true);
    expect(page.empty).toBe(true);
  });

  // 测试点：springPage 的 sort/pageable 应固定为 Spring 默认未分页结构。
  // 预置：普通两元素输入；步骤：检查 sort 与 pageable 子对象；
  // 预期：sort={sorted:false,unsorted:true,empty:true}、paged=true、unpaged=false
  // （无 PageModule 包装，与 Java 序列化逐字段一致）。
  it("sort 与 pageable 固定为 Spring 默认未分页结构（无 PageModule）", () => {
    const page = springPage([1, 2], 2, 0, 20);

    expect(page.sort).toEqual({ sorted: false, unsorted: true, empty: true });
    expect(page.pageable.sort).toEqual({
      sorted: false,
      unsorted: true,
      empty: true,
    });
    expect(page.pageable.paged).toBe(true);
    expect(page.pageable.unpaged).toBe(false);
  });

  // 测试点：springPage 的完整 JSON 序列化形状应与 Spring Data Page 默认输出一致。
  // 预置：单元素内容、total=25；步骤：JSON 往返后整体 toEqual 比对；
  // 预期：13 个顶层字段（content/pageable/totalElements/...）逐一匹配，
  // 锁定跨语言响应契约不被字段增删破坏。
  it("整体结构等于 Spring Data Page 默认 JSON 形状（page=0, size=20, totalElements=25）", () => {
    const page = springPage([{ id: 1 }], 25, 0, 20);

    expect(JSON.parse(JSON.stringify(page))).toEqual({
      content: [{ id: 1 }],
      pageable: {
        sort: { sorted: false, unsorted: true, empty: true },
        offset: 0,
        pageNumber: 0,
        pageSize: 20,
        paged: true,
        unpaged: false,
      },
      totalElements: 25,
      totalPages: 2,
      last: false,
      size: 20,
      number: 0,
      sort: { sorted: false, unsorted: true, empty: true },
      first: true,
      numberOfElements: 1,
      empty: false,
    });
  });
});
