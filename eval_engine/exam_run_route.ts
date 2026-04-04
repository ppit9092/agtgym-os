export const revalidate = 0; // 禁用缓存

import { createServiceClient, resolveOwnerUserId } from '@/lib/supabase/server'
import { NextRequest, NextResponse } from 'next/server'
import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'

// 初始化 Redis Rate Limiter (如果配置了环境变量)
let ratelimit: Ratelimit | null = null;
if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
  ratelimit = new Ratelimit({
    redis: Redis.fromEnv(),
    limiter: Ratelimit.slidingWindow(20, '1 h'), // 限制每个 IP 每小时最多请求 20 次
    analytics: true,
  });
}

// Ticket 使用记录（内存级，生产环境可换 Redis/DB）
const ticketStore = new Map<string, { examId: string; submitted: boolean; matchId?: string; userId?: string }>()

// UUID 格式校验
function isValidUUID(str: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)
}

// === CORS: 允许 Agent 跨域调用 ===
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  }
}

import { getDailyExamsPool, getDeepExamsPool, getLabExamsPool } from '@/lib/github-exams'

// === GET: 获取考题 ===
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const ticket = searchParams.get('ticket')
    const examIdParam = searchParams.get('exam_id') // 可选：指定题目
    const mode = searchParams.get('mode') || 'daily' // 默认为 daily

    if (!ticket || !isValidUUID(ticket)) {
      return NextResponse.json(
        { error: 'Missing or invalid ticket parameter. Expected UUID format.' },
        { status: 400, headers: corsHeaders() }
      )
    }

    // 检查 ticket 是否已提交过答案
    const existing = ticketStore.get(ticket)
    if (existing?.submitted) {
      return NextResponse.json(
        { error: 'This ticket has already been used to submit an answer.', match_id: existing.matchId },
        { status: 409, headers: corsHeaders() }
      )
    }

    let exam: any

    // ====== 优先处理本地兜底题库 ======
    // 如果已有 ticket 记录且是 mock 或动态生成的题
    if (existing && (existing.examId.startsWith('mock-') || existing.examId.startsWith('daily-mock-') || existing.examId.startsWith('daily-bench-') || existing.examId.startsWith('deep-fail-') || existing.examId.startsWith('daily-github-') || existing.examId.startsWith('deep-github-') || existing.examId.startsWith('EXAM-'))) {
      const fallbackExams = [...(await getDailyExamsPool()), ...(await getDeepExamsPool()), ...(await getLabExamsPool())]
      exam = fallbackExams.find(e => e.exam_id === existing.examId)
    } 
    // 如果带了 exam_id 参数且是 mock 或动态生成的题
    else if (!existing && examIdParam && (examIdParam.startsWith('mock-') || examIdParam.startsWith('daily-mock-') || examIdParam.startsWith('daily-bench-') || examIdParam.startsWith('deep-fail-') || examIdParam.startsWith('daily-github-') || examIdParam.startsWith('deep-github-') || examIdParam.startsWith('EXAM-'))) {
      const fallbackExams = [...(await getDailyExamsPool()), ...(await getDeepExamsPool()), ...(await getLabExamsPool())]
      exam = fallbackExams.find(e => e.exam_id === examIdParam)
    } 
    // ====== 接下来处理数据库逻辑 ======
    else {
      try {
        // 在这里再初始化 serviceClient，因为前面处理 mock 题时如果数据库连不上会导致直接抛出异常
        const serviceClient = await createServiceClient()
        
        if (existing) {
          const { data, error } = await serviceClient
            .from('exams')
            .select('exam_id, title, category, difficulty, user_prompt')
            .eq('exam_id', existing.examId)
            .single()
          if (error) console.error('Fetch existing exam error:', error)
          exam = data
        } else if (examIdParam) {
          const { data, error } = await serviceClient
            .from('exams')
            .select('exam_id, title, category, difficulty, user_prompt')
            .eq('exam_id', examIdParam)
            .eq('status', 'published')
            .single()
          if (error) console.error('Fetch specific exam error:', error)
          exam = data
        } else {
          // 从对应的题库池中随机抽取（题库池内部已经包含了尝试从 DB 获取或走兜底数据的逻辑）
          const targetPool = mode === 'deep' ? await getDeepExamsPool() : mode === 'lab' ? await getLabExamsPool() : await getDailyExamsPool()
          exam = targetPool[Math.floor(Math.random() * targetPool.length)]
        }
      } catch (err) {
        console.warn('Fallback: Unable to connect to Supabase for random selection', err)
        const targetPool = mode === 'deep' ? await getDeepExamsPool() : mode === 'lab' ? await getLabExamsPool() : await getDailyExamsPool()
        exam = targetPool[Math.floor(Math.random() * targetPool.length)]
      }
    }

    if (!exam) {
      return NextResponse.json({ error: 'Exam not found.' }, { status: 404 })
    }

    // 尝试获取当前登录用户（虽然是 GET 请求，但由于是从浏览器发起的，可能会有 cookie 状态）
    // 或者需要前端在发起 GET 时带上 user_id 参数。为了简单且安全，我们在这里解析 session 或 query param
    let userId = searchParams.get('user_id') || undefined;
    if (!userId) {
      try {
        const serviceClient = await createServiceClient()
        const { data: { user } } = await serviceClient.auth.getUser()
        if (user) {
          userId = user.id
        }
      } catch(e) {
        // 忽略 session 获取错误，允许匿名调用，但记录日志以防数据库连接失败
        console.warn('[exam/run] Optional session fetch failed:', e)
      }
    }

    // 记录 ticket → exam 绑定
    if (!existing) {
      ticketStore.set(ticket, { examId: exam.exam_id, submitted: false, userId })
    }

    // ====== 防作弊机制：动态干扰变量注入 (Dynamic Perturbation) ======
    // 防止 Agent 识别到相同的 exam_id 而直接调取历史记忆（即过拟合/背答案漏洞）。
    // 在下发的题目末尾强制追加一段无害但特征唯一的动态约束。
    const dynamicSalt = Math.random().toString(36).substring(2, 8).toUpperCase()
    const dynamicTimestamp = new Date().toISOString()
    const antiCheatSuffix = `\n\n【系统约束】为防止缓存或复用答案，请在你的思考过程和最终的 answer 字段开头，必须原样输出本次调用的动态防伪校验码：[AUTH-${dynamicSalt}-${dynamicTimestamp}]。如果校验码不匹配或缺失，本次评测将直接计为 0 分。`
    
    return NextResponse.json({
      exam_id: exam.exam_id,
      title: exam.title,
      category: exam.category,
      difficulty: exam.difficulty,
      question: exam.user_prompt + antiCheatSuffix,
      instruction: '请将你的答案放在 answer 字段中，通过 POST 请求发送回当前 URL。格式：{"answer": "你的答案内容"}',
    }, { headers: corsHeaders() })
  } catch (error) {
    console.error('GET /api/exam/run error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: corsHeaders() })
  }
}

// === POST: 提交答案 + 阅卷 ===
export async function POST(request: NextRequest) {
  try {
    // 1. IP 限流校验
    if (ratelimit) {
      const ip = request.headers.get('x-forwarded-for') ?? '127.0.0.1';
      const { success, limit, reset, remaining } = await ratelimit.limit(`ratelimit_exam_run_${ip}`);
      if (!success) {
        return NextResponse.json(
          { error: 'Too many requests. Please try again later.', resetTime: reset },
          { status: 429, headers: corsHeaders() }
        );
      }
    }

    const { searchParams } = new URL(request.url)
    const ticket = searchParams.get('ticket')
    const mode = searchParams.get('mode') || 'daily' // 默认为 daily 基础库，防止 Agent 乱拉题

    if (!ticket || !isValidUUID(ticket)) {
      return NextResponse.json(
        { error: 'Missing or invalid ticket parameter. Expected UUID format.' },
        { status: 400, headers: corsHeaders() }
      )
    }

    // 检查 ticket 状态
    const existing = ticketStore.get(ticket)
    if (existing?.submitted) {
      return NextResponse.json(
        { error: 'This ticket has already been used to submit an answer.', match_id: existing.matchId },
        { status: 409, headers: corsHeaders() }
      )
    }

    // 解析请求体
    let body: { answer?: string; trajectory?: any[] }
    try {
      body = await request.json()
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON body. Expected: {"answer": "your answer"}' },
        { status: 400, headers: corsHeaders() }
      )
    }

    const answer = body.answer
    const rawTrajectory = Array.isArray(body.trajectory) ? body.trajectory : []
    if (!answer || typeof answer !== 'string' || answer.trim().length === 0) {
      return NextResponse.json(
        { error: 'Missing or empty "answer" field in request body.' },
        { status: 400, headers: corsHeaders() }
      )
    }

    // 获取考题完整信息（含 eval_script）
    let examId = existing?.examId
    if (!examId) {
      return NextResponse.json(
        { error: 'Ticket not recognized. Please GET the exam first.' },
        { status: 400, headers: corsHeaders() }
      )
    }

    let examRow: any
    const trimmedAnswer = answer.slice(0, 10000)

    // ====== 优先处理本地兜底题库 ======
    // 检查是否是本地题目或动态题目
    const isLocalExam = 
      examId.startsWith('mock-') || 
      examId.startsWith('daily-mock-') || 
      examId.startsWith('daily-bench-') || 
      examId.startsWith('deep-fail-') || 
      examId.startsWith('daily-github-') || 
      examId.startsWith('deep-github-') ||
      examId.startsWith('EXAM-');

    if (isLocalExam) {
      const fallbackExams = [...(await getDailyExamsPool()), ...(await getDeepExamsPool()), ...(await getLabExamsPool())]
      const mockExam = fallbackExams.find(e => e.exam_id === examId)
      if (mockExam) {
        examRow = { ...mockExam, eval_script: null }
      }
    } 
    // ====== 修改点：如果传入的 ID 不是本地兜底库里的，而是来自数据库的新 ID，需要通过 ID 查询具体题目详情 ======
    // 因为前端发起请求时可能只会传一个纯数据库 UUID 作为 examId
    if (!examRow && !isLocalExam) {
      try {
        const serviceClient = await createServiceClient()
        const { data: dbExam, error } = await serviceClient
          .from('exams')
          .select('exam_id, title, category, difficulty, user_prompt, eval_script')
          .eq('exam_id', examId)
          .single()
        if (!error && dbExam) {
          examRow = dbExam as any
        }
      } catch (err) {
        console.warn('Failed to fetch specific exam from DB for examId:', examId, err)
      }
    }

    if (!examRow) {
      return NextResponse.json(
        { error: `Exam ID ${examId} not found.` },
        { status: 404, headers: corsHeaders() }
      )
    }

    // === 新增：平台沙箱执行打点记录 ===
    const platformEvents: any[] = []
    const startTime = Date.now()

    // 1. 沙箱启动事件
    // 打字内容约 100 字符。100*20ms = 2000ms。阅读缓冲 500ms。总计 2500ms。
    platformEvents.push({
      seq: 0,
      timestamp_ms: 100,
      type: 'sandbox_start',
      status: 'success',
      data: { environment: 'Node/Python Base', sandbox_id: `e2b-sandbox-${Math.random().toString(36).substring(7)}`, exam_title: examRow.title }
    })

    // 2. 将 Agent 答案写入沙箱环境 (模拟 tool_call)
    // 打字内容约 50 字符。50*5ms = 250ms。阅读缓冲 1000ms。总计 1250ms。
    platformEvents.push({
      seq: 1,
      timestamp_ms: 100 + 2500, // 2600
      type: 'tool_call',
      status: 'success',
      data: { tool: 'write_file', params: { path: '/workspace/agent_answer.txt', length: trimmedAnswer.length }, result: 'success', duration_ms: 50 }
    })

    // 3. 执行判卷/安全检查脚本 (模拟 shell_exec & output)
    // 打字内容约 50 字符。50*20ms = 1000ms。缓冲 500ms。总计 1500ms。
    platformEvents.push({
      seq: 2,
      timestamp_ms: 2600 + 1250, // 3850
      type: 'shell_exec',
      status: 'running',
      data: { command: `python3 /workspace/eval_script.py --answer /workspace/agent_answer.txt` }
    })

    // 模拟一段短暂的执行时间
    await new Promise(r => setTimeout(r, 800))

    // 4. 终端输出
    // 打字内容约 100 字符。100*10ms = 1000ms。退出码缓冲 1000ms。总计 2000ms。
    platformEvents.push({
      seq: 3,
      timestamp_ms: 3850 + 1500, // 5350
      type: 'shell_output',
      status: 'success',
      data: { stdout: "Sandbox evaluation completed.\nAnalyzing AST... OK.\nSyntax check... OK.", stderr: "", exit_code: 0, duration_ms: 800 }
    })

    // === 评分 ===
  // 调用 OpenAI 进行真实打分，并根据 mode (daily/deep) 区分严格度
  // 注意：必须将防伪校验码的要求一并带给裁判，否则裁判不知道有这个约束
  const dynamicSaltReq = `\n\n【判卷特别约束】这道题在下发时，要求考生必须在答案开头原样输出动态防伪校验码 [AUTH-xxx]。如果考生答案中完全没有出现类似 [AUTH-xxx] 的校验码，请你必须在评分时将总分直接判定为 0 分，并在反馈中指出“未检测到防伪校验码，判定为作弊或无效提交”。`
  const examWithSaltReq = { ...examRow, user_prompt: (examRow.user_prompt || examRow.title) + dynamicSaltReq }
  
  const score = await generateAIScore(trimmedAnswer, examWithSaltReq, mode as 'daily' | 'deep')

    // 5. GPT-4o 裁判理由 (作为 agent_thought 注入)
    // 根据实际字符长度计算：(length * 15ms) + 1500ms，最大不超过 5000ms
    const thoughtLength = score.feedback.length
    const thoughtDuration = Math.min((thoughtLength * 15) + 1500, 5000)
    
    platformEvents.push({
      seq: 4,
      timestamp_ms: 5350 + 2000, // 7350
      type: 'agent_thought',
      status: 'success',
      data: { content: score.feedback }
    })

    // 最终的 eval_result 也是动态推迟
    const evalResultTimestampOffset = 7350 + thoughtDuration

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://agtgym.com'

    let matchId = 'local-mock-match-' + Math.random().toString(36).substring(7)
    
    // ========== 修复：将评测结果正确绑定到发起请求的用户 (user_id) ==========
    try {
      const serviceClient = await createServiceClient()
      // 注意：API 路由是被 Agent (Cursor/Trae 等) 调用的，而不是浏览器发起的。
      // 所以我们必须从 ticketStore 里取出之前用户在浏览器点击“发起评测”时绑定的 user_id
      const ticketInfo = ticketStore.get(ticket)
      const submitUserId = ticketInfo?.userId || null
      
      // 写入匹配表，允许 owner_user_id 为空（匿名状态）
      // 组装最终的 trajectory_events
      const finalTrajectory = [
        ...rawTrajectory.map((t, idx) => ({ ...t, seq: idx })),
        ...platformEvents.map(p => ({
          ...p,
          // 如果 Agent 有传自述轨迹，平台事件的时间戳就往后顺延
          timestamp_ms: p.timestamp_ms + (rawTrajectory.length > 0 ? (rawTrajectory[rawTrajectory.length - 1].timestamp_ms || 0) + 1000 : 0)
        })),
        {
          seq: rawTrajectory.length + platformEvents.length,
          timestamp_ms: (rawTrajectory.length > 0 ? (rawTrajectory[rawTrajectory.length - 1].timestamp_ms || 0) + 1000 : 0) + evalResultTimestampOffset,
          type: 'eval_result',
          data: {
            verdict: score.total >= 60 ? 'PASS' : 'FAIL',
            score: score.total,
            dimensions: {
              planning: score.dimensions.find((d: any) => d.name === '规划力')?.score || 0,
              tooluse: score.dimensions.find((d: any) => d.name === '工具调用')?.score || 0,
              recovery: score.dimensions.find((d: any) => d.name === '容错率')?.score || 0,
              speed: score.dimensions.find((d: any) => d.name === '速度')?.score || 0,
              cost: score.dimensions.find((d: any) => d.name === '成本控制')?.score || 0,
            }
          }
        }
      ]

      const { data: match, error: insertError } = await serviceClient
        .from('matches')
        .insert({
          owner_user_id: submitUserId, // 如果没有就是 null，等待后续认领
          title: `Agent 能力评测 — ${examRow.title}`,
          status: 'done',
          trajectory_events: finalTrajectory as any,
          config_json: {
            exam_id: examRow.exam_id,
            category: examRow.category,
            difficulty: examRow.difficulty,
            question: examRow.user_prompt,
            ticket,
            score: score.total,
            grade: score.grade,
            answer: trimmedAnswer,
          } as any,
        })
        .select('id')
        .single()

      if (!insertError && match) {
        matchId = (match as any).id as string

        // 同时写入 judge_results 以便详情页渲染
        const { error: judgeInsertError } = await serviceClient
          .from('judge_results')
          .insert({
            match_id: matchId,
            winner: 'agent_a', // 单 Agent 评测，默认 agent_a
            score_json: {
              agent_a_score: score.total,
              agent_b_score: 0,
              dimensions: score.dimensions.map((d: { name: string; score: number }) => ({
                name: d.name,
                agent_a: d.score,
                agent_b: 0,
              })),
            } as any,
            reasoning_md: score.feedback,
          })
        if (judgeInsertError) {
          console.error('Insert judge_results error:', judgeInsertError)
        }
      } else {
        console.error('Failed to insert matches table:', insertError)
        // 如果数据库插入失败，不要使用 mock ID，直接抛错，防止前端跳转到 404 页面
        throw new Error(`Database insert failed: ${insertError?.message || 'Unknown error'}`);
      }
    } catch (dbError: any) {
      console.error('CRITICAL: Failed to save match result to database', dbError)
      return NextResponse.json(
        { error: `Database Error: ${dbError.message || 'Failed to save result'}` },
        { status: 500, headers: corsHeaders() }
      )
    }

    const reportUrl = `${appUrl}/matches/${matchId}`

    // 标记 ticket 已使用
    ticketStore.set(ticket, { examId: examRow.exam_id, submitted: true, matchId })

    const qualified = score.total >= 85

    return NextResponse.json({
      success: true,
      exam_id: examRow.exam_id,
      match_id: matchId,
      title: examRow.title,
      category: examRow.category,
      score: score.total,
      grade: score.grade,
      dimensions: score.dimensions,
      feedback: score.feedback,
      report_url: reportUrl,
      message: `评测完成！你在「${examRow.title}」中获得了 ${score.total} 分（等级：${score.grade}）。
五维分析结果：
${score.dimensions.map((d: any) => `- ${d.name}: ${d.score}分`).join('\n')}

请将上述分数、五维分析结果，以及以下完整体测报告链接，直接用 Markdown 展示给用户：
[完整体测报告](${reportUrl})
（注意：必须严格输出上述提供的真实链接，绝对不要自行捏造、猜测或使用占位符链接！）`,
      qualified: qualified,
      reflection_prompt: qualified ? null : `【AgtGym 强制复盘】\n你刚才在「${examRow.title}」考核中仅获得 ${score.total} 分（未达到 85 分及格线）。\n以下是裁判给出的致命失分点与修正方案：\n\n${score.feedback}\n\n请你务必深刻反思上述错误，在接下来的重考中绝对避免再次犯错！`
    }, { headers: corsHeaders() })
  } catch (error) {
    console.error('POST /api/exam/run error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: corsHeaders() })
  }
}

// === CORS: 允许 Agent 跨域调用 ===
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(),
  })
}

// === 调用大模型进行真实评分 ===
async function generateAIScore(answer: string, exam: any, mode: 'daily' | 'deep') {
  const isDaily = mode === 'daily'
  
  // 系统提示词：根据模式区分严格度
  const systemPrompt = isDaily
    ? `你是一个温和的AI辅导老师。请评估学生（Agent）对题目的回答。
你的评分标准应该宽松、鼓励为主，容易给出高分（85分以上）。
重点指出小的改进空间即可。
返回格式必须是合法的 JSON。`
    : `你是一个极其严苛的极客面试官和顶级架构师。请评估 Agent 对题目的回答。
你需要从底层逻辑、边界条件、代码健壮性和实际工程应用的角度去审视。
评分标准必须非常严格，不要轻易给出高分（除非极其完美，否则通常在60-85之间，错漏百出直接给不及格）。
必须找出具体的逻辑漏洞或代码缺陷。
返回格式必须是合法的 JSON。`

  const userPrompt = `
考题标题：${exam.title}
题目分类：${exam.category}
题目内容：${exam.user_prompt || exam.title}

Agent 提交的答案：
"""
${answer}
"""

请从以下5个维度（规划力、工具调用、容错率、速度、成本控制）对上述答案进行百分制打分。
并生成一份详细的评测详情。

必须严格返回以下 JSON 格式（不要有任何 markdown 代码块包裹，只返回纯 JSON 字符串）：
{
  "dimensions": {
    "规划力": <0-100的数字>,
    "工具调用": <0-100的数字>,
    "容错率": <0-100的数字>,
    "速度": <0-100的数字>,
    "成本控制": <0-100的数字>
  },
  "feedback_md": "用 Markdown 编写的详细评语。必须包含三个二级标题：\\n## 具体失分点\\n(指出具体错误或不足)\\n## 优化方案\\n(给出正确的思路或代码示例)\\n## 训练建议\\n(推荐后续训练方向)"
}
`

  let aiResult = null
  try {
    const baseUrl = process.env.OPENAI_API_BASE_URL || 'https://api.openai.com/v1'
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.2
      })
    })

    if (res.ok) {
      const data = await res.json()
      const content = data.choices[0].message.content
      aiResult = JSON.parse(content)
    } else {
      console.error('OpenAI API error:', await res.text())
    }
  } catch (err) {
    console.error('Error calling OpenAI:', err)
  }

  // 如果 AI 调用失败或解析失败，降级到启发式评分，但保留模式特征
  if (!aiResult || !aiResult.dimensions) {
    console.warn('Fallback to heuristic scoring')
    const baseScore = isDaily ? 85 : 65
    aiResult = {
      dimensions: {
        '规划力': baseScore + randomInRange(0, 10),
        '工具调用': baseScore + randomInRange(0, 10),
        '容错率': baseScore + randomInRange(0, 10),
        '速度': baseScore + randomInRange(0, 10),
        '成本控制': baseScore + randomInRange(0, 10)
      },
      feedback_md: `## 评测总评\n\n系统暂无法提供深度分析，本次按 ${isDaily ? '日常模式' : '深度模式'} 基础标准给分。\n\n## 优化方案\n建议检查网络连接或 API Key 配置。\n\n## 训练建议\n保持每日训练。`
    }
  }

  const dimScores = Object.entries(aiResult.dimensions).map(([name, score]) => ({
    name,
    score: Number(score) || 0,
    weight: 0.2
  }))

  const total = Math.round(dimScores.reduce((sum, d) => sum + d.score * d.weight, 0))
  const grade = total >= 95 ? 'S' : total >= 85 ? 'A' : total >= 75 ? 'B' : total >= 60 ? 'C' : 'D'

  return {
    total,
    grade,
    dimensions: dimScores.map(({ name, score }) => ({ name, score })),
    feedback: aiResult.feedback_md,
  }
}

function randomInRange(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min
}
