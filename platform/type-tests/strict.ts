// 关闭索引检查或放宽可选字段时，下面的约束会使类型检查失败。
type Assert<T extends true> = T;
declare const frames: readonly { timeMs: number }[];
const firstFrame = frames[0];
type FrameOptions = { timeMs?: number };

export type MissingFrameIsPossible = Assert<undefined extends typeof firstFrame ? true : false>;
export type ExplicitUndefinedIsRejected = Assert<
  { timeMs: undefined } extends FrameOptions ? false : true
>;
