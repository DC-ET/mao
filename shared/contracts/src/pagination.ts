/**
 * 通用分页契约。
 * 后端列表类接口的响应统一遵循此结构；前端消费时可通过泛型获得 items 类型。
 * 列表结果契约一律 `extends PageResult<T>` 追加自己的扩展字段，勿重抄四元组（OD-29）。
 * （PageQuery 已删除：全仓 0 消费者，且没有真实「page/size 入参」查询契约可套。）
 */
export interface PageResult<T> {
  records: T[];
  total: number;
  page: number;
  size: number;
}
