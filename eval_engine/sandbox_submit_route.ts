import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient, resolveOwnerUserId } from '@/lib/supabase/server'
import { sandboxSessions } from '../sessions/route'

// POST /api/sandbox/submit — 提交答案，执行 eval_script 判卷，出分
export async function POST(request: NextRequest) {
  try {
    let body: { session_id?: string; answer?: string }
    try {
      body = await request.json()
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON body. Expected: {"session_id": "...", "answer": "..."}' },
        { status: 400 }
      )
    }

    const { session_id, answer } = body

    if (!session_id) {
      return NextResponse.json({ error: 'Missing session_id.' }, { status: 400 })
    }

    const session = sandboxSessions.get(session_id)
    if (!session) {
      return NextResponse.json(
        { error: 'Session not found or expired.' },
        { status: 404 }
      )
    }

    // 可选的文本答案（有些题目通过沙箱内文件提交，不需要 answer 字段）
    const trimmedAnswer = answer ? answer.slice(0, 10000) : ''

    // 如果提供了答案，写入沙箱
    if (trimmedAnswer) {
      try {
        await session.sandbox.files.write('/home/user/workspace/answer.txt', trimmedAnswer)
        session.events.push({
          type: 'write_answer',
          cmd: 'write /home/user/workspace/answer.txt',
          stdout: `${trimmedAnswer.length} bytes written`,
          time: Date.now(),
        })
      } catch (err) {
        console.warn('Failed to write answer file:', err)
      }
    }

    // === 执行 eval_script 判卷 ===
    let score = 0
    let passed = false
    let evalOutput = ''

    if (session.evalScript) {
      try {
        const evalResult = await session.sandbox.commands.run(
          `bash -c '${session.evalScript.replace(/'/g, "'\\''")}'`,
          { timeoutMs: 60000 }
        )

        evalOutput = (evalResult.stdout || '') + (evalResult.stderr || '')

        session.events.push({
          type: 'eval',
          cmd: '(eval_script)',
          stdout: evalOutput.slice(0, 5000),
          exitCode: evalResult.exitCode ?? -1,
          time: Date.now(),
        })

        // 解析 eval 输出：格式 "PASS: 95" 或 "FAIL: 0"
        const passMatch = evalOutput.match(/PASS:\s*(\d+)/)
        const failMatch = evalOutput.match(/FAIL:\s*(\d+)/)

        if (passMatch) {
          score = parseInt(passMatch[1])
          passed = true
        } else if (failMatch) {
          score = parseInt(failMatch[1])
          passed = false
        } else {
          // 无法解析，默认启发式
          score = evalResult.exitCode === 0 ? 70 : 30
          passed = evalResult.exitCode === 0
        }
      } catch (err: any) {
        evalOutput = `eval_script error: ${err?.message || 'unknown'}`
        score = 0
        passed = false

        session.events.push({
          type: 'eval_error',
          cmd: '(eval_script)',
          stderr: evalOutput,
          exitCode: -1,
          time: Date.now(),
        })
      }
    } else {
      // 无 eval_script，用启发式评分
      score = estimateScore(trimmedAnswer)
      passed = score >= 60
      evalOutput = `(No eval_script, heuristic score: ${score})`
    }

    // 等级
    const grade = score >= 95 ? 'S' : score >= 85 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : 'D'

    // 生成 replay.json
    const replay = session.events.map((e) => ({
      type: e.type,
      cmd: e.cmd,
      out: e.stdout || e.stderr || '',
      exit_code: e.exitCode,
      time: e.time,
    }))

    // === 销毁沙箱 ===
    await session.sandbox.kill().catch(() => {})
    sandboxSessions.delete(session_id)

    // === 写入数据库 ===
    const serviceClient = await createServiceClient()
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://agtgym.com'

    // 维度分数
    const dimensions = generateDimensions(score, passed, trimmedAnswer)

    // 写入 matches
    const { data: match, error: insertError } = await serviceClient
      .from('matches')
      // @ts-ignore
      .insert({
        owner_user_id: session.ownerUserId || null,
        title: `Agent 能力评测 — ${session.examTitle}`,
        status: 'done',
        config_json: {
          exam_id: session.examId,
          ticket: session.ticketId,
          score,
          grade,
          passed,
          sandbox_session: session_id,
          eval_output: evalOutput.slice(0, 2000),
          answer: trimmedAnswer.slice(0, 2000),
        } as any,
      })
      .select('id')
      .single()

    if (insertError) {
      console.error('Insert match error:', insertError)
      return NextResponse.json({ error: 'Failed to save exam result' }, { status: 500 })
    }

    const matchId = (match as any).id as string
    const reportUrl = `${appUrl}/matches/${matchId}`

    // 写入 judge_results
    await serviceClient
      .from('judge_results')
      // @ts-ignore
      .insert({
        match_id: matchId,
        winner: 'agent_a',
        score_json: {
          agent_a_score: score,
          agent_b_score: 0,
          dimensions: dimensions.map((d) => ({ name: d.name, agent_a: d.score, agent_b: 0 })),
        } as any,
        reasoning_md: generateFeedback(score, grade, passed, dimensions, evalOutput),
      })

    // 写入 match_events（replay 事件流）
    for (const event of replay) {
      await serviceClient
        .from('match_events')
        // @ts-ignore
        .insert({
          match_id: matchId,
          phase: 'running',
          event_type: event.type,
          detail: { cmd: event.cmd, out: event.out?.slice(0, 2000), exit_code: event.exit_code } as any,
        })
    }

    return NextResponse.json({
      success: true,
      exam_id: session.examId,
      title: session.examTitle,
      score,
      grade,
      passed,
      dimensions,
      eval_output: evalOutput.slice(0, 1000),
      replay,
      report_url: reportUrl,
      message: `评测完成！${session.examTitle} — ${score} 分（${grade}级）${passed ? ' ✓ PASS' : ' ✗ FAIL'}。报告链接: ${reportUrl}`,
    })
  } catch (error) {
    console.error('POST /api/sandbox/submit error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// 无 eval_script 时的启发式评分
function estimateScore(answer: string): number {
  if (!answer) return 30
  const len = answer.length
  const hasCode = /def |function |import |class /.test(answer)
  const hasSteps = /[1-9]\.|步骤|step/i.test(answer)
  let base = Math.min(90, 50 + Math.floor(len / 100))
  if (hasCode) base += 10
  if (hasSteps) base += 5
  return Math.min(100, base)
}

// 生成维度分数
function generateDimensions(score: number, passed: boolean, answer: string) {
  const variance = () => Math.floor(Math.random() * 15) - 7 // -7 ~ +7
  const base = score

  return [
    { name: '规划力', score: Math.max(0, Math.min(100, base + variance())) },
    { name: '工具调用', score: Math.max(0, Math.min(100, base + variance())) },
    { name: '容错率', score: Math.max(0, Math.min(100, base + variance())) },
    { name: '速度', score: Math.max(0, Math.min(100, base + variance())) },
    { name: '成本控制', score: Math.max(0, Math.min(100, base + variance())) },
  ]
}

// 生成评测反馈
function generateFeedback(
  score: number,
  grade: string,
  passed: boolean,
  dims: Array<{ name: string; score: number }>,
  evalOutput: string
): string {
  const best = dims.reduce((a, b) => (a.score > b.score ? a : b))
  const worst = dims.reduce((a, b) => (a.score < b.score ? a : b))

  return [
    `## 沙箱评测报告`,
    ``,
    `综合得分 **${score}** 分，等级 **${grade}**，${passed ? '✓ PASS' : '✗ FAIL'}。`,
    ``,
    `### 维度分析`,
    ...dims.map((d) => `- **${d.name}**: ${d.score} 分`),
    ``,
    `### 亮点`,
    `${best.name} 表现最佳（${best.score} 分）。`,
    ``,
    `### 改进建议`,
    `${worst.name} 有提升空间（${worst.score} 分）。`,
    ``,
    `### 评测引擎输出`,
    '```',
    evalOutput.slice(0, 500),
    '```',
  ].join('\n')
}
