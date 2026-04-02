const { createClient } = require('@supabase/supabase-js')
const { OpenAI } = require('openai')

const OPENAI_API_KEY = "sk-YOUR_OPENAI_API_KEY_HERE"

if (!OPENAI_API_KEY) {
  console.error('OPENAI_API_KEY is missing from environment variables')
  process.exit(1)
}

const fetch = require('node-fetch');

const openai = new OpenAI({
  apiKey: OPENAI_API_KEY,
  timeout: 120000,
  baseURL: 'https://api.openai.com/v1',
  fetch: (url, init) => {
    // 寮哄埗浣跨敤鏈湴浠ｇ悊锛岃В鍐冲浗鍐呯綉缁滆姹?OpenAI API 瓒呮椂闂
    const HttpsProxyAgent = require('https-proxy-agent');
    const proxy = process.env.HTTPS_PROXY || 'http://127.0.0.1:7890';
    init.agent = new HttpsProxyAgent(proxy);
    return fetch(url, init);
  }
})

const supabaseUrl = "https://ougnovfusakvdsgoqusi.supabase.co"
const supabaseKey = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im91Z25vdmZ1c2FrdmRzZ29xdXNpIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc3NDE5MjkwMSwiZXhwIjoyMDg5NzY4OTAxfQ.YCA4F3g2btphLrjfiBTNuoDNj-JBdDCeOSiyLZiO-vk" // 寮哄埗浣跨敤 Service Role Key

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
浣犳槸涓€涓笓涓氱殑 AI Agent 璇勬祴涓撳銆備互涓嬫槸鏉ヨ嚜 philschmid/ai-agent-benchmark-compendium 鐨勫熀鍑嗘祴璇曞悎闆嗘枃妗ｏ細

${content.substring(0, 12000)}

璇锋牴鎹繖浜涘熀鍑嗘祴璇曪紙濡傚伐鍏疯皟鐢ㄣ€佹帹鐞嗐€佺紪鐮佺瓑锛夛紝鎻愬彇骞惰璁?10 閬撻珮璐ㄩ噺鐨?Agent 鏃ュ父鑰冮銆?
杩斿洖涓ユ牸鐨?JSON 鏍煎紡锛屼笉瑕佸寘鍚?Markdown 浠ｇ爜鍧楁爣璁帮紙濡?\`\`\`json 锛夈€?

鏍煎紡瑕佹眰锛?
[
  {
    "exam_id": "daily-github-1",
    "title": "绠€鐭殑棰樼洰鍚嶇О",
    "category": "宸ュ叿璋冪敤",
    "difficulty": 3,
    "user_prompt": "缁?Agent 瀹為檯鎵ц鐨?Prompt 鎸囦护",
    "eval_script": null
  }
]
纭繚 exam_id 浠?daily-github-1 鍒?daily-github-10銆?
`

  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini', // 鎹㈢敤閫熷害鏇村揩鐨勬ā鍨?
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
浣犳槸涓€涓笓涓氱殑 AI Agent 鏋舵瀯甯堝拰璇勬祴涓撳銆備互涓嬫槸鍏充簬 AI Agent 澶辫触妯″紡鐨勬€荤粨锛?

${combinedContent}

璇疯璁?10 閬撯€滅洿鍑荤伒榄傗€濈殑娣卞害璁粌棰橈紝蹇呴』瑕嗙洊浠ヤ笅 10 涓柟鍚戯細鍙潬鎬с€侀暱鏃跺簭瑙勫垝銆佸伐鍏疯鐢ㄣ€佸畨鍏ㄩ槻寰°€佽蹇嗕涪澶便€佸Agent姝婚攣銆佹暟鎹川閲忋€乀oken浼樺寲銆佽竟鐣屾祴璇曘€佹ā绯婃寚浠ゅ榻愩€?

杩斿洖涓ユ牸鐨?JSON 鏍煎紡锛屼笉瑕佸寘鍚?Markdown 浠ｇ爜鍧楁爣璁般€?

鏍煎紡瑕佹眰锛?
[
  {
    "exam_id": "deep-github-1",
    "title": "绠€鐭殑棰樼洰鍚嶇О",
    "category": "閫昏緫鎺ㄧ悊",
    "difficulty": 5,
    "user_prompt": "瀹规槗瀵艰嚧澶辫触妯″紡鐨勯櫡闃遍鎸囦护",
    "eval_script": null
  }
]
纭繚 exam_id 浠?deep-github-1 鍒?deep-github-10銆?
`

  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini', // 鎹㈢敤閫熷害鏇村揩鐨勬ā鍨?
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

  // 鍒犻櫎鏃х殑 github 鍔ㄦ€侀搴?
  console.log('Deleting old github exams from DB...')
  await supabase.from('exams').delete().like('exam_id', 'daily-github-%')
  await supabase.from('exams').delete().like('exam_id', 'deep-github-%')

  // 鏍煎紡鍖栦负 exams 琛ㄩ渶瑕佺殑缁撴瀯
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
  
  // 涓存椂锛氬厛灏濊瘯妫€鏌ヨ〃鏄惁瀛樺湪锛屾墦鍗板嚭鏉?
  const { data: testData, error: testError } = await supabase.from('exams').select('count', { count: 'exact', head: true })
  if (testError) {
    console.error('Test query failed:', testError)
  } else {
    console.log('Test query success, table exists.')
  }

  // 閫愭潯鎻掑叆锛岄伩鍏嶆壒閲忔彃鍏ュ彲鑳藉鑷寸殑鏌愪簺鏈煡閿欒鎴栧瓧娈电被鍨嬩笉鍖归厤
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

// 鏇挎崲鍘熷鎻掑叆閫昏緫锛屾敼涓哄厛鏌ュ鏋滄姤閿欙紝鍒欒烦杩?
async function forceInsert(data) {
  for (const item of data) {
     console.log('Inserting', item.exam_id)
     // 閫氳繃 match_events 鎴栧叾浠栬〃涓存椂瀛橈紵涓嶈锛屽繀椤诲缓琛?
  }
}

main().catch(console.error)
