# 软件设计文档索引

`docs/04-设计规范/` 保存按业务域组织的目标设计，用于讨论领域模型、状态机、API 和演进方向。它不是当前实现清单，也不是验收证据。

阅读前先确认：

- 当前完成度只看 [实现状态](../01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/02-%E5%AE%9E%E7%8E%B0%E7%8A%B6%E6%80%81.md)；
- 当前运行机制只看 [系统架构](../02-%E7%B3%BB%E7%BB%9F%E6%9E%B6%E6%9E%84)；
- 测试命令和结果只看 [验收矩阵](../01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md)；
- SDD 中标为“规划”“目标”“未实现”的表、接口和 Redis key 均不能计入交付。

## 领域导航

| 域 | 核心概念 | 设计入口 |
|----|----------|----------|
| 用户域 | User、Role、Profile、Session | [01-用户域](./01-%E7%94%A8%E6%88%B7%E5%9F%9F) |
| 内容域 | Note、Image、Tag、Category | [02-内容域](./02-%E5%86%85%E5%AE%B9%E5%9F%9F) |
| 社交域 | Like、Follow、Comment、Notification | [03-社交域](./03-%E7%A4%BE%E4%BA%A4%E5%9F%9F) |
| Feed 域 | Session、Exposure、Cursor、Cache | [04-Feed域](./04-Feed%E5%9F%9F) |
| 推荐域 | Recall、Rank、ReRank、Cold Start、A/B、Serving | [05-推荐域](./05-%E6%8E%A8%E8%8D%90%E5%9F%9F) |
| 搜索域 | Query、Index、Suggest、Ranking | [06-搜索域](./06-%E6%90%9C%E7%B4%A2%E5%9F%9F) |
| 审核域 | Text/Image Review、Audit Flow | [07-审核域](./07-%E5%AE%A1%E6%A0%B8%E5%9F%9F) |
| 运营域 | Dashboard、Config、Experiment | [08-运营域](./08-%E8%BF%90%E8%90%A5%E5%9F%9F) |
| 机器学习域 | Feature、Training、Serving Lifecycle | [09-机器学习域](./09-%E6%9C%BA%E5%99%A8%E5%AD%A6%E4%B9%A0%E5%9F%9F) |

## 文档写法

每份领域文档应先写“当前边界”，再写目标设计。当前边界只给稳定摘要并链接实现状态/architecture，不复制测试数量、端口清单或模型指标。跨域调用链放 architecture；局部类和函数不变量放源码注释。

设计发生变化时同步更新相关领域文档；实现落地后更新 [实现状态](../01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/02-%E5%AE%9E%E7%8E%B0%E7%8A%B6%E6%80%81.md) 和 [验收矩阵](../01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md)，不要在本索引再维护第二份状态表。
