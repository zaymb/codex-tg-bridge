# FIXLOG

- 2026-08-07 / targeted owner-DM 回复连续三次被判 `malformed Telegram decision output`，正文未送达 / 模型 schema 强制提供且允许任意根级 `text`，parser 与 relay 却只接受空串，已知非法状态仍可被生成 / 从模型侧 Telegram decision 移除根级 `text`，内部 relay 空串由 connector 机械生成；targeted、skip、commentary、mixed terminal/TG 与全量 412 项测试通过，尚未部署
- 2026-08-06 / away 错误挡住 owner DM，群内 @bot 只解锁不直通，并让后续非授权 turn 把共享线程 permission 降成 readOnly / away 把所有普通消息一并排队，mention 被重新放回积压队列；connector 又用持久化 thread policy 表示逐消息权限 / away 只挡普通群消息，owner DM 永远直通，owner 任意 @bot 立即解锁并绕过合并；逐消息权限只由 capability 与审批闸执行，不再改共享线程 policy
- 2026-08-01 / 回复最新 Telegram 消息时误用 reply 会被语义闸拦截，成稿无法送达 / prompt 说明未能机械约束模型输出，闸门只拒绝不纠正 / direct 与 relay 出站 hook 将最新 reply 规范为 send，并在下一次可信任对话提醒 agent；旧消息 reply 和错误路由继续严格校验
- 2026-08-01 / 非授权 Telegram turn 会把共享 Codex 线程临时切成 readOnly，connector 若在恢复前退出，本地 TUI 会永久残留只读权限 / turn/start 对共享线程施加了持久化的权限覆盖，再依赖 turn 完成后的反向覆盖恢复 / Telegram turn 不再覆盖 approvalPolicy 或 sandboxPolicy，只保留逐消息 mayExecute=false 与审批自动拒绝
