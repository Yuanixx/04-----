/**
 * @file spring-page.ts
 * @brief springPage 工厂：产出与 Spring Data Page 默认 JSON 序列化逐字段一致的形状。
 * @description 锁定 content/pageable/sort/totalPages/first/last/numberOfElements 等 13 个顶层字段的跨语言契约（无 PageModule 包装）。size<=0 安全退化空页；整除边界不产生空尾页。
 */
/**
 * 模拟 Spring Data Page 默认 JSON 序列化，无 PageModule。
 *
 * 对应 Java GET /api/v1/notes 返回的 org.springframework.data.domain.Page<Note>
 * 在应用未注册 Spring Data Jackson PageModule（且 application.yml 无 spring.jackson.*
 * 定制）时的默认 Jackson 结构：{content, pageable:{sort:{sorted,unsorted,empty},
 * offset,pageNumber,pageSize,paged,unpaged}, totalElements, totalPages, last, size,
 * number, sort:{sorted,unsorted,empty}, first, numberOfElements, empty}。
 *
 * sort 固定为未排序（列表查询使用 PageRequest.of(page, size)，无 Sort 参数），
 * 与 Spring 默认序列化一致。
 */
export interface SpringPage<T> {
  content: T[];
  pageable: {
    sort: { sorted: false; unsorted: true; empty: true };
    offset: number;
    pageNumber: number;
    pageSize: number;
    paged: true;
    unpaged: false;
  };
  totalElements: number;
  totalPages: number;
  last: boolean;
  size: number;
  number: number;
  sort: { sorted: false; unsorted: true; empty: true };
  first: boolean;
  numberOfElements: number;
  empty: boolean;
}

/**
 * 按 Spring Data Page 语义生成分页结构：
 * - totalPages = size<=0 ? 0 : Math.ceil(totalElements/size)
 * - last = page >= totalPages-1（Spring isLast = !hasNext，totalPages=0 时 last=true）
 * - first = page===0；empty = numberOfElements===0；numberOfElements = content.length
 * - offset = page*size
 */
export function springPage<T>(
  content: T[],
  totalElements: number,
  page: number,
  size: number,
): SpringPage<T> {
  const totalPages = size <= 0 ? 0 : Math.ceil(totalElements / size);
  const numberOfElements = content.length;
  return {
    content,
    pageable: {
      sort: { sorted: false, unsorted: true, empty: true },
      offset: page * size,
      pageNumber: page,
      pageSize: size,
      paged: true,
      unpaged: false,
    },
    totalElements,
    totalPages,
    last: page >= totalPages - 1,
    size,
    number: page,
    sort: { sorted: false, unsorted: true, empty: true },
    first: page === 0,
    numberOfElements,
    empty: numberOfElements === 0,
  };
}
