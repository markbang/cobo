# Agent v2 ↔ d141164 · offline only

仅用于已迁移到 `0003_agent_prompt_hash` 的 direct/agent 库（`setup_version=-1`），不是 full 库降级。用新版目录的脚本和**同一份最新库**；不要还原发布前的旧库，否则会丢消息。

1. 每次操作前停止接流，等对话、后台记忆任务结束，停掉所有实例和数据库连接，关闭自动重启。用 SQLite 的 `.backup` 做当前库的一致性备份并保护好文件。`--offline` 是人工确认；独占锁不能替代停服。
2. 回退前执行第一条。成功后才用 d141164 挂原库启动，验证工作台、历史消息和收发。
3. 再升级前重复第 1 步，执行第二条。成功后才启动新版，核对回退期间的新消息和记忆。不要在两步之间启动新版，它可能分配新的记忆会话。

```sh
bun --no-env-file packages/server/scripts/memory-rollback.ts detach --offline /absolute/current.sqlite
# Run d141164 here. Drain, stop and back up again before restore.
bun --no-env-file packages/server/scripts/memory-rollback.ts restore --offline /absolute/current.sqlite
```

`detach` 在原库 `cobo_v2_rollback` 保存映射，只解绑记忆会话（cos 随触发器同步）。`restore` 要求用户、空间、Bot 和主会话不变、无新冲突，验证回填成功后才移除映射表。两步均独占事务，不回退迁移、不改消息、登录或工作区文件。非零退出时停止切换，检查锁、流式消息、绑定及映射；不要手改、删表或用旧备份覆盖当前库。
