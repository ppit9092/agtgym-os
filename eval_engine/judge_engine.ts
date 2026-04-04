import { createServiceClient } from '@/lib/supabase/server'
import { z } from 'zod'

// === 单 Agent 评测专用类型 ===
export const ExamScoreSchema = z.object({
  score: z.number().min(0).max(100),
  grade: z.string(),
  passed: z.boolean(),
  dimensions: z.array(z.object({
    name: z.string(),
    score: z.number(),
  })),
})

export type ExamScore = z.infer<typeof ExamScoreSchema>

// 段位体系
export type Rank = '青铜' | '白银' | '黄金' | '铂金' | '钻石' | '大师' | '王者' | '见习' | '初级' | '中级' | '高级' | '专家' | '首席' | '传奇'

export interface RankInfo {
  rank: Rank
  label: string
  color: string   // tailwind color token
  icon: string    // emoji
  minScore: number
}

export const RANK_TIERS: RankInfo[] = [
  { rank: '王者', label: '王者', color: 'text-[#FF4444]', icon: '👑', minScore: 96 },
  { rank: '大师', label: '大师', color: 'text-[#CC00FF]', icon: '🔮', minScore: 89 },
  { rank: '钻石', label: '钻石', color: 'text-[#7DF9FF]', icon: '💎', minScore: 79 },
  { rank: '铂金', label: '铂金', color: 'text-[#b0c4de]', icon: '💠', minScore: 66 },
  { rank: '黄金', label: '黄金', color: 'text-[#FFD700]', icon: '🥇', minScore: 51 },
  { rank: '白银', label: '白银', color: 'text-[#A8A9AD]', icon: '🥈', minScore: 31 },
  { rank: '青铜', label: '青铜', color: 'text-[#CD7F32]', icon: '🥉', minScore: 0 },
]

export const PRO_RANK_TIERS: RankInfo[] = [
  { rank: '传奇', label: '传奇', color: 'text-[#FF4444]', icon: '🌌', minScore: 96 },
  { rank: '首席', label: '首席', color: 'text-[#FF8C00]', icon: '👑', minScore: 89 },
  { rank: '专家', label: '专家', color: 'text-[#CC00FF]', icon: '🧠', minScore: 79 },
  { rank: '高级', label: '高级', color: 'text-[#7DF9FF]', icon: '⚡', minScore: 66 },
  { rank: '中级', label: '中级', color: 'text-[#FFD700]', icon: '🛡️', minScore: 51 },
  { rank: '初级', label: '初级', color: 'text-[#A8A9AD]', icon: '🔧', minScore: 31 },
  { rank: '见习', label: '见习', color: 'text-[#808080]', icon: '👽', minScore: 0 },
]

export function getRank(score: number, isProfessional: boolean = false): RankInfo {
  const tiers = isProfessional ? PRO_RANK_TIERS : RANK_TIERS;
  for (const tier of tiers) {
    if (score >= tier.minScore) return tier
  }
  return tiers[tiers.length - 1]
}

// 等级（S/A/B/C/D）
export function getGrade(score: number): string {
  if (score >= 95) return 'S'
  if (score >= 85) return 'A'
  if (score >= 75) return 'B'
  if (score >= 60) return 'C'
  return 'D'
}

type SupabaseServiceClient = Awaited<ReturnType<typeof createServiceClient>>

/**
 * ExamJudge — 单 Agent 评测判卷引擎
 * 替代原有的 VS 双 Agent JudgeEngine
 */
export class ExamJudge {
  private supabase: SupabaseServiceClient | null = null

  async initialize() {
    this.supabase = await createServiceClient()
  }

  /**
   * 存储评测结果到 judge_results 表
   * 兼容旧表结构（winner 字段保留为 'agent_a'，agent_b_score=0）
   */
  async storeResult(matchId: string, examScore: ExamScore, reasoningMd: string) {
    if (!this.supabase) throw new Error('Judge not initialized')

    const { error } = await this.supabase
      .from('judge_results')
      .insert({
        match_id: matchId,
        winner: 'agent_a', // 单 Agent 评测，固定值
        score_json: {
          agent_a_score: examScore.score,
          agent_b_score: 0,
          dimensions: examScore.dimensions.map(d => ({
            name: d.name,
            agent_a: d.score,
            agent_b: 0,
          })),
        },
        reasoning_md: reasoningMd,
      } as any) // 使用 as any 规避 Supabase 严格类型校验导致编译报错，同时移除 @ts-ignore

    if (error) throw new Error(`Failed to store result: ${error.message}`)

    // 更新 match 状态
    await this.supabase
      .from('matches')
      .update({ status: 'done' } as any) // 移除 @ts-ignore
      .eq('id', matchId)
  }

  /**
   * 从 eval_script 输出解析分数
   */
  parseEvalOutput(output: string): { score: number; passed: boolean } {
    const passMatch = output.match(/PASS:\s*(\d+)/)
    const failMatch = output.match(/FAIL:\s*(\d+)/)

    if (passMatch) return { score: parseInt(passMatch[1]), passed: true }
    if (failMatch) return { score: parseInt(failMatch[1]), passed: false }
    return { score: 0, passed: false }
  }
}
