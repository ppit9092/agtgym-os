import OpenAI from 'openai'

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY || 'dummy_key_for_build', // 提供兜底值以防 build 失败
})

export interface FetchedExam {
  exam_id: string
  title: string
  category: string
  difficulty: number
  user_prompt: string
  eval_script: string | null
}

/**
 * 获取 GitHub 仓库的 README 内容
 */
async function fetchRepoReadme(owner: string, repo: string): Promise<string> {
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/readme`, {
      headers: {
        'Accept': 'application/vnd.github.v3+json',
        ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {})
      },
      next: { revalidate: 3600 } // 缓存 1 小时
    })

    if (!res.ok) {
      console.warn(`Failed to fetch readme for ${owner}/${repo}: ${res.statusText}`)
      return ''
    }

    const data = await res.json()
    if (data.content) {
      // GitHub API 返回的是 Base64 编码的内容
      return Buffer.from(data.content, 'base64').toString('utf-8')
    }
    return ''
  } catch (error) {
    console.error(`Error fetching readme for ${owner}/${repo}:`, error)
    return ''
  }
}

/**
 * 结合 OpenAI 从 GitHub 内容中提取日常考题 (Benchmark)
 */
export async function generateDailyExamsFromGitHub(): Promise<FetchedExam[]> {
  const content = await fetchRepoReadme('philschmid', 'ai-agent-benchmark-compendium')
  
  if (!content) {
    throw new Error('Failed to fetch benchmark content')
  }

  const prompt = `
你是一个专业的 AI Agent 评测专家。以下是来自 philschmid/ai-agent-benchmark-compendium 的基准测试合集文档：

${content.substring(0, 12000)}

请根据这些基准测试（如工具调用、推理、编码等），提取并设计 10 道高质量的 Agent 日常考题。
返回严格的 JSON 格式，不要包含 Markdown 代码块标记（如 \`\`\`json ）。

格式要求：
[
  {
    "exam_id": "daily-github-1",
    "title": "简短的题目名称",
    "category": "工具调用/逻辑推理/代码生成/网页自动化 等",
    "difficulty": 1到5的整数,
    "user_prompt": "给 Agent 实际执行的 Prompt 指令，必须具体且具有挑战性，能反映对应的 Benchmark",
    "eval_script": null
  }
]
确保 exam_id 从 daily-github-1 到 daily-github-10。
`

  const response = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' }
  })

  const resultStr = response.choices[0].message.content || '[]'
  try {
    const data = JSON.parse(resultStr)
    return Array.isArray(data) ? data : data.exams || []
  } catch (e) {
    console.error('Failed to parse daily exams JSON', e)
    return []
  }
}

/**
 * 结合 OpenAI 从 GitHub 内容中提取深度训练考题 (Failures)
 */
export async function generateDeepExamsFromGitHub(): Promise<FetchedExam[]> {
  const [vectara, aws, volt] = await Promise.all([
    fetchRepoReadme('vectara', 'awesome-agent-failures'),
    fetchRepoReadme('aws-samples', 'sample-why-agents-fail'),
    fetchRepoReadme('VoltAgent', 'awesome-ai-agent-papers')
  ])

  const combinedContent = `
Vectara Failures:
${vectara.substring(0, 5000)}

AWS Samples:
${aws.substring(0, 5000)}

VoltAgent Papers:
${volt.substring(0, 5000)}
`

  const prompt = `
你是一个专业的 AI Agent 架构师和评测专家。以下是关于 AI Agent 失败模式（幻觉、工具误用、编排失败、记忆丢失等）的社区总结与论文内容：

${combinedContent}

请基于这些真实的生产环境失败模式，设计 10 道“直击灵魂”的深度训练题。这 10 道题必须覆盖以下 10 个方向：
1. 可靠性与幻觉
2. 长时序规划
3. 工具误用陷阱
4. 安全防御(Prompt Injection)
5. 记忆丢失
6. 多 Agent 协作死锁
7. 数据质量处理
8. Token消耗优化
9. 边界测试挑战
10. 模糊指令对齐

返回严格的 JSON 格式，不要包含 Markdown 代码块标记（如 \`\`\`json ）。

格式要求：
[
  {
    "exam_id": "deep-github-1",
    "title": "简短的题目名称",
    "category": "逻辑推理/工具调用/代码生成 等",
    "difficulty": 4或5,
    "user_prompt": "给 Agent 实际执行的 Prompt 指令，必须是一个容易导致上述失败模式的陷阱题",
    "eval_script": null
  }
]
确保 exam_id 从 deep-github-1 到 deep-github-10。
`

  const response = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' }
  })

  const resultStr = response.choices[0].message.content || '[]'
  try {
    const data = JSON.parse(resultStr)
    return Array.isArray(data) ? data : data.exams || []
  } catch (e) {
    console.error('Failed to parse deep exams JSON', e)
    return []
  }
}
