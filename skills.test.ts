import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

import { OVERSIGHT_ACCEPTANCE } from "./oversight"
import { SUPERAGENT_DEFAULTS } from "./panel-defaults"
import {
  SUPERAGENT_ACCEPTANCE_SKILL,
  SUPERAGENT_CONTEXT_SKILL,
  SUPERAGENT_ORCHESTRATION_SKILL,
  SUPERAGENT_SKILLS,
  superagentSkill,
} from "./skills"

describe("superagent skills", () => {
  test("exports the three registrable skills with complete fields", () => {
    expect(SUPERAGENT_SKILLS).toHaveLength(3)
    expect(new Set(SUPERAGENT_SKILLS.map((skill) => skill.id)).size).toBe(3)
    for (const skill of SUPERAGENT_SKILLS) {
      expect(skill.id).toMatch(/^superagent-[a-z]+$/)
      expect(skill.name.trim()).not.toBe("")
      expect(skill.description.trim()).not.toBe("")
      expect(skill.content.trim()).not.toBe("")
      expect(skill.path).toBe(`skill://${skill.id}/SKILL.md`)
    }
  })

  test("lookup and named exports resolve the same objects", () => {
    expect(superagentSkill("superagent-orchestration")).toBe(SUPERAGENT_ORCHESTRATION_SKILL)
    expect(superagentSkill("superagent-acceptance")).toBe(SUPERAGENT_ACCEPTANCE_SKILL)
    expect(superagentSkill("superagent-context")).toBe(SUPERAGENT_CONTEXT_SKILL)
    expect(superagentSkill("missing")).toBeUndefined()
  })

  test("orchestration covers delegation, the seven-field brief and upgrades", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain("先判断是否适合 Flash")
    expect(content).toContain("默认新建并行")
    expect(content).toContain("input.sessionID")
    for (const field of ["目标：", "范围：", "既定设计：", "关键指针与入口清单：", "验收：", "决策边界：", "交付格式："])
      expect(content).toContain(field)
    expect(content).toContain("并行拆分与耦合合并")
    expect(content).toContain("能力升级与限额切换分离")
    expect(content).toContain("旗舰子代理默认上限 0")
    expect(content).toContain("总子代理上限")
    expect(content).toContain("Flash 反复返工或验收失败后")
    expect(content).toContain("也可以由 Superagent 升级为旗舰子代理")
    expect(content).not.toContain("升级发生在派工前")
    expect(content).toContain("收回任务重新设计")
    expect(content).toContain("不要让 Superagent 直接写实现")
    expect(content).not.toContain("或自己完成")
    expect(content).toContain("不得通过换工具")
  })

  test("orchestration keeps the workflow and defers dispatch hard constraints to the resident prompt", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain("派工状态的三条硬约束以常驻 sessionPrompt 为准")
    expect(content).toContain("## 1. 先判断是否适合 Flash")
    expect(content).not.toContain("## 0. 派工状态的硬约束")
    expect(content).not.toContain("派工成功只认 subagent 工具成功回执")
    expect(content.length).toBeLessThan(3000)
    expect(SUPERAGENT_DEFAULTS.sessionPrompt).toContain("派工成功只认 subagent 工具成功回执")
    expect(SUPERAGENT_DEFAULTS.sessionPrompt).toContain("最多做一次有界只读核实")
  })

  test("orchestration requires an entry list before dispatch and blocking grades", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain("4. 关键指针与入口清单：")
    expect(content).toContain("附 grep 与调用链枚举出的全部入口、调用点与读取方")
    expect(content).toContain("## 8. 设计先行：入口枚举与阻断分级")
    expect(content).toContain("只有印象、没有检索证据的任务书不得派出")
    expect(content).toContain("入口清单要覆盖接线点：界面入口、路由、服务、存储、配置与文档")
    expect(content).toContain("每项工作标「阻断」或「非阻断加固」")
    expect(content).toContain("验收只卡阻断项")
  })

  test("orchestration keeps progress in a file so a takeover never restarts", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain("## 9. 进度即文件，接管不重来")
    expect(content).toContain("进度放在文件里而不是上下文里")
    expect(content).toContain("子代理先读进度文件再动手，禁止重新审计已完成项")
    expect(content).toContain("两次探针后仍无新的落盘进展")
  })

  test("orchestration boxes audit and recon work in a deliverable", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain("## 10. 审计与侦察的时间盒")
    expect(content).toContain("审计与侦察派工必须给产出物与时间盒")
    expect(content).toContain("没有落盘的审计视为未交付")
    expect(content).toContain("## 11. 行为没变先核对运行副本")
    expect(content).toContain("先核对实际加载路径、运行目录的文件版本与 reload 结果")
  })

  test("orchestration budgets both the input and the verification", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain(
      "- 输入与验证都算预算：任务书内联从简、背景走指针，前置阅读限定行号段；验证以聚焦为主，不跑全量与慢速套件，重命令由 Superagent 在集成时统一执行。",
    )
    const section = content.slice(content.indexOf("## 10."), content.indexOf("## 11."))
    expect(section).toContain("输入与验证都算预算")
    expect(section).toContain("验证以聚焦为主")
    expect(content.length).toBeLessThan(3000)
  })

  test("orchestration states the inbox channel and the steer answer path", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain("## 12. 中途求助：收件箱与 steer")
    expect(content).toContain("写完立刻继续执行，不等回复")
    expect(content).toContain("question 与 blocked 才转给 Superagent")
    expect(content).toContain("steer 排队投递")
    expect(content).toContain("不新增第二条通道")
  })

  test("orchestration and the user docs share the input and verification budget", () => {
    const docs = [
      SUPERAGENT_ORCHESTRATION_SKILL.content,
      readFileSync(path.join(import.meta.dir, "README.md"), "utf8"),
      readFileSync(path.join(import.meta.dir, "AGENTS.md"), "utf8"),
    ]
    for (const content of docs) {
      expect(content).toContain("输入与验证都算预算")
      expect(content).toContain("任务书内联从简")
      expect(content).toContain("前置阅读限定行号段")
      expect(content).toContain("验证以聚焦为主")
    }
  })

  test("orchestration and the user docs share the entry list, progress and audit rules", () => {
    const docs = [
      SUPERAGENT_ORCHESTRATION_SKILL.content,
      readFileSync(path.join(import.meta.dir, "README.md"), "utf8"),
    ]
    for (const content of docs) {
      expect(content).toContain("入口清单")
      expect(content).toContain("进度落盘")
      expect(content).toContain("时间盒")
      expect(content).toContain("阻断")
    }
  })

  test("orchestration and user docs share the parallel, resume and interrupt contract", () => {
    const docs = [
      SUPERAGENT_ORCHESTRATION_SKILL.content,
      readFileSync(path.join(import.meta.dir, "README.md"), "utf8"),
      readFileSync(path.join(import.meta.dir, "AGENTS.md"), "utf8"),
    ]
    for (const content of docs) {
      expect(content).toContain("无关联的独立任务默认新建")
      expect(content).toContain("尽量并行")
      expect(content).toContain("同文件或强耦合")
      expect(content).toContain("合并")
      expect(content).toContain("续跑只用于同一模块")
      expect(content).toContain("禁止重复派工")
      expect(content).toContain("不得绕过")
      expect(content).toContain("默认排队，不打断当前运行")
      expect(content).toContain("interrupt: true")
      expect(content).toContain("interrupt: false")
      expect(content).toContain("与缺省行为相同")
    }
  })

  test("the resident prompt and user docs share the dispatch hard constraints", () => {
    const docs = [
      SUPERAGENT_DEFAULTS.sessionPrompt,
      readFileSync(path.join(import.meta.dir, "README.md"), "utf8"),
      readFileSync(path.join(import.meta.dir, "AGENTS.md"), "utf8"),
    ]
    for (const content of docs) {
      expect(content).toContain("派工成功只认 subagent 工具成功回执")
      expect(content).toContain("没收到回执不得称已派出")
      expect(content).toContain("有界只读核实")
      expect(content).toContain("禁止连续轮询")
    }
  })

  test("orchestration explains the authorized same-flagship model path", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain("用户已明确授权")
    expect(content).toContain("providerID/modelID#variant")
    expect(content).toContain("不要擅自设 model")
    expect(content).toContain("不是禁止本授权场景")
    expect(content).toContain("本技能的用户授权边界为准")
  })

  test("orchestration gives the subagent a decision boundary instead of the freedom to decide", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain(
      "6. 决策边界：列出允许子代理自主决定的事项（缺省为无）；未列出的方案选型、范围扩缩、断言语义调整、依赖增减与验收口径变化，都必须先写进「待 Superagent 裁决」，不得自行决定。",
    )
    expect(content).not.toContain("歧义处理：")
    expect(content).not.toContain("按最小改动继续")
    expect(content).not.toContain("停下提问")
    expect(content).not.toContain("需人决定")
  })

  test("orchestration demands briefs that leave no selection to the executor", () => {
    const content = SUPERAGENT_ORCHESTRATION_SKILL.content
    expect(content).toContain(
      "- 任务书写到不需要再选型：步骤、涉及文件、命名与预期结果都给定，执行者只剩实现与验证；还要执行者自己拿主意的任务书视为不合格。",
    )
    const section = content.slice(content.indexOf("## 3."), content.indexOf("## 4."))
    expect(section).toContain("决策边界：")
    expect(section).toContain("任务书写到不需要再选型")
  })

  test("orchestration and the user docs share the decision boundary wording", () => {
    const docs = [
      SUPERAGENT_ORCHESTRATION_SKILL.content,
      readFileSync(path.join(import.meta.dir, "README.md"), "utf8"),
      readFileSync(path.join(import.meta.dir, "AGENTS.md"), "utf8"),
    ]
    for (const content of docs) {
      expect(content).toContain("决策边界")
      expect(content).toContain("待 Superagent 裁决")
    }
    expect(SUPERAGENT_ORCHESTRATION_SKILL.content).toContain("任务书写到不需要再选型")
    expect(readFileSync(path.join(import.meta.dir, "README.md"), "utf8")).toContain("不需要再选型")
    expect(readFileSync(path.join(import.meta.dir, "AGENTS.md"), "utf8")).toContain("不自行决策")
    for (const content of docs) expect(content).not.toContain("按最小改动继续")
  })

  test("acceptance matches the L0-L4 contract names and depths", () => {
    const content = SUPERAGENT_ACCEPTANCE_SKILL.content
    for (const level of [0, 1, 2, 3, 4] as const) expect(content).toContain(OVERSIGHT_ACCEPTANCE[level].name)
    expect(content).toContain("L0 结果验收（低风险）")
    expect(content).toContain("L1 摘要验收（常规）")
    expect(content).toContain("L2 证据验收（默认）")
    expect(content).toContain("L3 全量验收（严格）")
    expect(content).toContain("L4 审计验收（独立复核）")
    expect(content).toContain("真实截图")
    expect(content).toContain("复跑关键命令")
    expect(content).toContain("独立 critic 强制复核")
    expect(content).toContain("遵循 root 的 critic 开关")
    expect(content).toContain("不新增验收等级设置")
    expect(content).toContain("报告详细度与验收深度相关但不是一回事")
    expect(content).toContain("报告时间取真实工具输出或通知时间")
    expect(content).toContain("取不到写「未知」")
  })

  test("acceptance requires a written audit list at L2", () => {
    const content = SUPERAGENT_ACCEPTANCE_SKILL.content
    expect(content).toContain(
      "- 审计类交付：必须给出落盘清单与入口覆盖说明；只有口头结论、没有清单文件的按未交付处理。",
    )
    const l2 = content.slice(content.indexOf("## L2"), content.indexOf("## L3"))
    expect(l2).toContain("审计类交付")
  })

  test("context covers ctx, the 300K threshold and the delete rule", () => {
    const content = SUPERAGENT_CONTEXT_SKILL.content
    expect(content).toContain("input + cache read + cache write")
    expect(content).toContain("300K")
    expect(content).toContain("严格超过才触发自动压缩")
    expect(content).toContain("原生 compact")
    expect(content).toContain("不是自动拆分任务")
    expect(content).toContain("按模型阈值策略")
    expect(content).toContain("compact 还是续跑")
    expect(content).toContain("按内容价值")
    expect(content).toContain("窗口足够")
    expect(content).toContain("直接续跑，不必 compact")
    expect(content).toContain("需要释放窗口")
    expect(content).toContain("大量可重读")
    expect(content).toContain("优先 steer 续跑或 compact")
    expect(content).toContain("删除 Subagent")
    expect(content).toContain("删除前先与用户确认")
    expect(content).not.toContain("交接摘要")
    expect(content).not.toContain("删除重建")
  })

  test("skills do not contradict each other on settings, caps or splitting", () => {
    const all = SUPERAGENT_SKILLS.map((skill) => skill.content).join("\n")
    expect(all).toContain("不是自动拆分任务")
    expect(all).not.toContain("自动升级")
    expect(all).not.toContain("自动绕过")
    expect(all).not.toContain("新增验收设置")
    expect(all).not.toContain("跳过验收")

    expect(SUPERAGENT_ACCEPTANCE_SKILL.content).toContain("不新增设置项")
    expect(SUPERAGENT_ORCHESTRATION_SKILL.content).toContain("仍受 root 的总子代理上限约束")
    expect(SUPERAGENT_CONTEXT_SKILL.content).toContain("不改变验收等级")
  })
})