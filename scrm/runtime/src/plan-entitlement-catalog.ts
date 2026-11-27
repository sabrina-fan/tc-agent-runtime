import { z } from 'zod';

export const planIdSchema = z.enum(['advanced', 'elite', 'strategic']);
export const planSelectionSchema = z
  .array(planIdSchema)
  .min(1)
  .max(3)
  .refine(plans => new Set(plans).size === plans.length, '每档套餐只能指定一次');
type PlanId = z.infer<typeof planIdSchema>;

const courseSchema = z.object({ name: z.string(), updatesYears: z.number().int().positive() });
const planSchema = z.object({
  id: planIdSchema,
  sourceProductCode: z.number().int(),
  productName: z.string(),
  tierName: z.string(),
  priceCny: z.number().int().positive(),
  growthTerms: z.string(),
  editedVideos: z.number().int().positive(),
  accountSetupPlan: z.string(),
  tools: z.object({
    edition: z.enum(['专业版', '旗舰版']),
    editingSupport: z.string(),
    dailyPublishLimit: z.number().int().positive().nullable().describe('套餐工具的发布辅助条数，null 表示不限'),
    features: z.array(z.string()),
  }),
  coaching: z.object({
    vipDays: z.number().int().positive(),
    groupHours: z.string(),
    liveQaSessions: z.number().int().positive().nullable().describe('集中答疑直播次数，null 表示待确认'),
    urgentResponseHours: z.number().int().positive().optional(),
    mentorOneOnOneSessions: z.number().int().positive().optional(),
    offlineFullDaySessions: z.number().int().positive().optional(),
  }),
  extraMaterials: z.array(z.string()),
  extraSupplyChain: z.array(z.string()),
  extraCourses: z.array(courseSchema),
  pendingConfirmations: z.array(z.string()),
});
const sharedSchema = z.object({
  platforms: z.array(z.string()),
  courses: z.array(courseSchema),
  realShotLibraryYears: z.number().int().positive(),
  supplyChainYears: z.number().int().positive(),
  supplyChain: z.array(z.string()),
});
export const planCatalogResultSchema = z.object({
  ok: z.literal(true),
  source: z.object({
    mode: z.literal('local-plan-catalog'),
    revision: z.string(),
    document: z.string(),
    worksheet: z.string(),
    range: z.string(),
  }),
  scope: z.literal('standard-plan-terms'),
  data: z.object({ shared: sharedSchema, plans: z.array(planSchema) }),
});

const source = {
  mode: 'local-plan-catalog',
  revision: 'pet-partner-plans.2026-11-06.v2',
  document: '2026二转产品价格体系',
  worksheet: '宠物',
  range: 'A4:K6',
} as const;

const shared = {
  platforms: ['抖音', '小红书', '微信视频号'],
  courses: [
    { name: 'AI工具快速上手课（写文案、做图、做视频）', updatesYears: 3 },
    { name: '宠物爆单带货课程（抖音、小红书、微信视频号）', updatesYears: 3 },
  ],
  realShotLibraryYears: 3,
  supplyChainYears: 3,
  supplyChain: ['供应链一键代发', '选品库它主义专属佣金', '店铺客服一键接入', '产品售后处理'],
} satisfies z.infer<typeof sharedSchema>;

const flagshipFeatures = ['数据分析导出', '竞品带货监控', '自动生成AI带货文案'];
const extraCourses = [{ name: '玩转自媒体必学技能课（含拍摄、剪辑等）', updatesYears: 3 }];
const extraSupplyChain = ['爆品提前24小时销售', '账号广告费优先接单'];
const plans = {
  advanced: {
    id: 'advanced',
    sourceProductCode: 1003,
    productName: '宠物带货博主高阶训练营（它主义线上加盟）',
    tierName: '高阶合伙人',
    priceCny: 2998,
    growthTerms: '抖音、小红书、视频号三选一涨1000粉',
    editedVideos: 7,
    accountSetupPlan: '1对1定制专属账号搭建计划',
    tools: {
      edition: '专业版',
      editingSupport: '真人加AI剪辑辅助',
      dailyPublishLimit: 3,
      features: ['数据分析导出', '生成带货文案后需手动修改'],
    },
    coaching: { vipDays: 60, groupHours: '10:00–21:00即时响应', liveQaSessions: 8 },
    extraMaterials: [],
    extraSupplyChain: [],
    extraCourses: [],
    pendingConfirmations: [],
  },
  elite: {
    id: 'elite',
    sourceProductCode: 1004,
    productName: '宠物带货博主精英训练营（它主义线上加盟）',
    tierName: '精英合伙人',
    priceCny: 4998,
    growthTerms: '抖音、小红书、视频号涨1000粉（三选二，按原表表述）',
    editedVideos: 50,
    accountSetupPlan: '1对1专业导师定制专属账号搭建计划',
    tools: {
      edition: '旗舰版',
      editingSupport: '全真人剪辑辅助',
      dailyPublishLimit: null,
      features: flagshipFeatures,
    },
    coaching: {
      vipDays: 120,
      groupHours: '10:00–23:00即时响应',
      liveQaSessions: 16,
      urgentResponseHours: 2,
      mentorOneOnOneSessions: 4,
      offlineFullDaySessions: 1,
    },
    extraMaterials: ['优先使用VIP独家素材库1年'],
    extraSupplyChain,
    extraCourses,
    pendingConfirmations: ['右侧另列的矩阵课范围及终身更新口径待业务确认'],
  },
  strategic: {
    id: 'strategic',
    sourceProductCode: 1005,
    productName: '宠物带货博主顶流训练营（它主义线上加盟）',
    tierName: '战略合伙人',
    priceCny: 6998,
    growthTerms: '抖音、小红书、视频号各涨1000粉',
    editedVideos: 85,
    accountSetupPlan: '1对1明星导师定制专属账号搭建计划',
    tools: {
      edition: '旗舰版',
      editingSupport: '全真人剪辑辅助',
      dailyPublishLimit: null,
      features: [...flagshipFeatures, '一键挂载带货链接'],
    },
    coaching: {
      vipDays: 180,
      groupHours: '10:00–23:00即时响应',
      liveQaSessions: 24,
      urgentResponseHours: 2,
      mentorOneOnOneSessions: 6,
      offlineFullDaySessions: 2,
    },
    extraMaterials: ['VIP独家素材库3年优先使用', '定制化拍摄指导（如家里有宠物）'],
    extraSupplyChain,
    extraCourses,
    pendingConfirmations: ['右侧另列的定制课范围及终身复训口径待业务确认', '广告接单是否为最高优先级待业务确认'],
  },
} satisfies Record<PlanId, z.infer<typeof planSchema>>;

export function getPlanEntitlements(selection: PlanId[] = [...planIdSchema.options]) {
  return planCatalogResultSchema.parse({
    ok: true,
    source,
    scope: 'standard-plan-terms',
    data: { shared, plans: selection.map(id => plans[id]) },
  });
}

export const planEntitlementInstructions = `
学员询问高阶、精英、战略（顶流）档的标准权益、价格、陪跑期限或档位差异时，先用 getPlanEntitlements 查相关档位。只问标准权益时，直接回答所问条款。个人购买和当前可用权益以可信业务系统查询为准，学员自述档位只用于解释该档标准条款。把 coaching.vipDays 准确称为 VIP 陪跑答疑期，区分课程更新期、素材使用期和平台账号资格。按问题简短回答已确认字段，待确认事项仅在被问到时说明，不能自行补全次数或承诺终身权益。
`;
