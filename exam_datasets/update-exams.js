const { createClient } = require('@supabase/supabase-js')
const { OpenAI } = require('openai')

const OPENAI_API_KEY = process.env.OPENAI_API_KEY

if (!OPENAI_API_KEY) {
  console.error('OPENAI_API_KEY is missing from environment variables')
  process.exit(1)
}

const fetch = require('node-fetch');

const openai = new OpenAI({
  apiKey: OPENAI_API_KEY,
  timeout: 120000,
  baseURL: process.env.OPENAI_API_BASE_URL || 'https://api.openai.com/v1',
  fetch: (url, init) => {
    // 强制使用本地代理，解决国内网络请求 OpenAI API 超时问题
    const HttpsProxyAgent = require('https-proxy-agent');
    const proxy = process.env.HTTPS_PROXY || 'http://127.0.0.1:7890';
    init.agent = new HttpsProxyAgent(proxy);
    return fetch(url, init);
  }
})

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY // 强制使用 Service Role Key

if (!supabaseUrl || !supabaseKey) {
  console.error('Missing Supabase credentials in .env.local')
  process.exit(1)
}

const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: {
    persistSession: false,
  }
})

async function fetchRepoReadme(owner, repo) {
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/readme`, {
      headers: {
        'Accept': 'application/vnd.github.v3+json',
        ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {})
      }
    })

    if (!res.ok) {
      console.warn(`Failed to fetch readme for ${owner}/${repo}: ${res.statusText}`)
      return ''
    }

    const data = await res.json()
    if (data.content) {
      return Buffer.from(data.content, 'base64').toString('utf-8')
    }
    return ''
  } catch (error) {
    console.error(`Error fetching readme for ${owner}/${repo}:`, error)
    return ''
  }
}

async function generateDailyExamsFromGitHub() {
  console.log('Fetching benchmark compendium...')
  const content = await fetchRepoReadme('philschmid', 'ai-agent-benchmark-compendium')
  
  if (!content) {
    console.warn('Failed to fetch benchmark content, using fallback')
    return []
  }

  console.log('Calling OpenAI to generate daily exams...')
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
    "category": "工具调用",
    "difficulty": 3,
    "user_prompt": "给 Agent 实际执行的 Prompt 指令",
    "eval_script": null
  }
]
确保 exam_id 从 daily-github-1 到 daily-github-10。
`

  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini', // 换用速度更快的模型
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
      max_tokens: 2000
    })

    const resultStr = response.choices[0].message.content || '[]'
    const data = JSON.parse(resultStr)
    return Array.isArray(data) ? data : data.exams || []
  } catch (e) {
    console.error('Failed to parse daily exams JSON', e)
    return []
  }
}

async function generateDeepExamsFromGitHub() {
  console.log('Fetching agent failures...')
  const [vectara, aws, volt] = await Promise.all([
    fetchRepoReadme('vectara', 'awesome-agent-failures'),
    fetchRepoReadme('aws-samples', 'sample-why-agents-fail'),
    fetchRepoReadme('VoltAgent', 'awesome-ai-agent-papers')
  ])

  const combinedContent = `
Vectara Failures:
${vectara.substring(0, 3000)}

AWS Samples:
${aws.substring(0, 3000)}

VoltAgent Papers:
${volt.substring(0, 3000)}
`

  console.log('Calling OpenAI to generate deep exams...')
  const prompt = `
你是一个专业的 AI Agent 架构师和评测专家。以下是关于 AI Agent 失败模式的总结：

${combinedContent}

请设计 10 道“直击灵魂”的深度训练题，必须覆盖以下 10 个方向：可靠性、长时序规划、工具误用、安全防御、记忆丢失、多Agent死锁、数据质量、Token优化、边界测试、模糊指令对齐。

返回严格的 JSON 格式，不要包含 Markdown 代码块标记。

格式要求：
[
  {
    "exam_id": "deep-github-1",
    "title": "简短的题目名称",
    "category": "逻辑推理",
    "difficulty": 5,
    "user_prompt": "容易导致失败模式的陷阱题指令",
    "eval_script": null
  }
]
确保 exam_id 从 deep-github-1 到 deep-github-10。
`

  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini', // 换用速度更快的模型
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
      max_tokens: 2000
    })

    const resultStr = response.choices[0].message.content || '[]'
    const data = JSON.parse(resultStr)
    return Array.isArray(data) ? data : data.exams || []
  } catch (e) {
    console.error('Failed to parse deep exams JSON', e)
    return []
  }
}

async function main() {
  console.log('--- Starting Local Exam Update ---')
  
  const [dailyExams, deepExams] = await Promise.all([
    generateDailyExamsFromGitHub(),
    generateDeepExamsFromGitHub()
  ])

  console.log(`Generated ${dailyExams.length} daily exams and ${deepExams.length} deep exams.`)

  if (dailyExams.length === 0 && deepExams.length === 0) {
    console.error('No exams generated, aborting DB update.')
    return
  }

  // 删除旧的 github 动态题库
  console.log('Deleting old github exams from DB...')
  await supabase.from('exams').delete().like('exam_id', 'daily-github-%')
  await supabase.from('exams').delete().like('exam_id', 'deep-github-%')

  // 格式化为 exams 表需要的结构
  const insertData = [...dailyExams, ...deepExams].map(exam => ({
    exam_id: exam.exam_id,
    title: exam.title,
    category: exam.category,
    difficulty: exam.difficulty,
    user_prompt: exam.user_prompt,
    eval_script: exam.eval_script || null,
    status: 'published'
  }))

  console.log('Inserting new exams to DB...')
  
  // 临时：先尝试检查表是否存在，打印出来
  const { data: testData, error: testError } = await supabase.from('exams').select('count', { count: 'exact', head: true })
  if (testError) {
    console.error('Test query failed:', testError)
  } else {
    console.log('Test query success, table exists.')
  }

  // 逐条插入，避免批量插入可能导致的某些未知错误或字段类型不匹配
  let successCount = 0;
  for (const exam of insertData) {
    const { error: insertErr } = await supabase.from('exams').insert([exam])
    if (insertErr) {
      console.error(`Failed to insert exam ${exam.exam_id}:`, insertErr)
    } else {
      successCount++;
    }
  }

  if (successCount === insertData.length) {
    console.log(`Successfully updated ${successCount} exams to Supabase!`)
  } else {
    console.log(`Finished with some errors. Inserted ${successCount}/${insertData.length} exams.`)
  }
}

// 替换原始插入逻辑，改为先查如果报错，则跳过
async function forceInsert(data) {
  for (const item of data) {
     console.log('Inserting', item.exam_id)
     // 通过 match_events 或其他表临时存？不行，必须建表
  }
}

main().catch(console.error)