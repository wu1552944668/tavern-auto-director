import crypto from 'node:crypto';
import type { DiceEventRecord, DiceTier, RandomIntensity } from './types.js';

export interface RollDiceResult {
  sides: number;
  count: number;
  rolls: number[];
  total: number;
}

/**
 * Cryptographically strong true-random dice roller backed by Node.js `crypto.randomInt`.
 */
export function rollDice(sides = 100, count = 1): RollDiceResult {
  const safeSides = Math.max(2, Math.min(10000, Math.floor(sides)));
  const safeCount = Math.max(1, Math.min(50, Math.floor(count)));
  const rolls: number[] = [];
  let total = 0;
  for (let i = 0; i < safeCount; i++) {
    const val = crypto.randomInt(1, safeSides + 1);
    rolls.push(val);
    total += val;
  }
  return { sides: safeSides, count: safeCount, rolls, total };
}

/**
 * Evaluates a 1d100 roll against the selected random event intensity.
 * IMPORTANT: Never injects generic cliché tropes (e.g. "sudden rain" or "random stranger").
 * Instead, emits pure fate polarity & intensity so the writer derives organic events strictly
 * from the active worldbook, canon rules, character motives, and existing plot conflicts.
 */
export function rollAutoTurnEvent(
  intensity: RandomIntensity,
  options?: { forcedRoll?: number; stopOnCriticalDice?: boolean },
): DiceEventRecord | undefined {
  if (intensity === 'off') {
    return undefined;
  }

  const roll =
    typeof options?.forcedRoll === 'number'
      ? Math.max(1, Math.min(100, Math.floor(options.forcedRoll)))
      : crypto.randomInt(1, 101);
  const stopOnCrit = options?.stopOnCriticalDice !== false;

  let tier: DiceTier = 'normal';
  let label = '常规推进';
  let directive =
    '命运平稳：严格顺应当前人物性格、各自信息差与主线冲突自然演进，无需强行制造外部巧合。';
  let triggersBrake = false;
  let suggestNarratorTurn = false;

  if (intensity === 'low') {
    if (roll <= 6) {
      tier = 'minor_twist';
      label = '轻微阻力 · 暗流';
      directive = `命运微偏负向（1d100=${roll}）：必须从当前世界观规则、已有伏笔或某位角色基于自身立场的独立行动中，自然衍生出一处轻微阻力、误判或微妙摩擦（严禁套用无关巧合或天降事件）。`;
      suggestNarratorTurn = roll <= 2;
    } else if (roll >= 95) {
      tier = 'minor_boon';
      label = '意外契机 · 助力';
      directive = `命运微偏正向（1d100=${roll}）：必须从当前世界观、人物关系或既有线索中，自然浮现一处合理契机、关键细节或出人意料的默契助力（严禁违背人设或角色全知）。`;
    }
  } else if (intensity === 'medium') {
    if (roll <= 5) {
      tier = 'crit_fail';
      label = '大失败 · 局势骤变';
      directive = `命运重大负向转折（1d100=${roll}）：基于当前世界书的底层矛盾、对手/第三方势力的暗线布局或人物性格缺陷引发的连锁后果，引爆一场逻辑自洽的重大挫折或危机；充分呈现多方反应后，在关键应对瞬间刹车交还选择权。`;
      triggersBrake = stopOnCrit;
      suggestNarratorTurn = true;
    } else if (roll <= 18) {
      tier = 'minor_twist';
      label = '阻力与变数';
      directive = `命运负向波动（1d100=${roll}）：由场上或暗线人物的独立决策、世界观既定限制或既有矛盾发酵，带来一个需要正面应对的新阻碍或冲突升级（严格保持角色信息差与逻辑自洽）。`;
      suggestNarratorTurn = roll <= 10;
    } else if (roll >= 96) {
      tier = 'crit_success';
      label = '大成功 · 关键破局';
      directive = `命运重大正向转折（1d100=${roll}）：经由人物符合性格的主动抉择、巧妙联动或长线伏笔兑现，促成一次令人拍案叫绝的关键突破或高价值转机；清晰展现新局面后刹车交还选择权。`;
      triggersBrake = stopOnCrit;
    } else if (roll >= 83) {
      tier = 'minor_boon';
      label = '契机与转机';
      directive = `命运正向波动（1d100=${roll}）：由某位角色主动采取的合理行动或既有线索的自然交汇，为当前主线/冲突打开一个有趣的新切入点或有利局势。`;
    }
  } else {
    // high intensity (Anko / high-drama causal mode)
    if (roll <= 8) {
      tier = 'crit_fail';
      label = '大失败 · 高能危机';
      directive = `命运剧烈负向转折（1d100=${roll}）：将当前世界观与多方势力/人物矛盾推向爆发点，引发逻辑严密的突发危机或重大失控；严禁为制造戏剧性而 OOC，呈现震撼后果后立刻刹车交还控制权。`;
      triggersBrake = stopOnCrit;
      suggestNarratorTurn = true;
    } else if (roll <= 28) {
      tier = 'minor_twist';
      label = '强烈变数';
      directive = `命运明显负向波动（1d100=${roll}）：让其他角色、阵营或世界观既定法则主动介入，打破现有平衡并制造鲜明的戏剧张力与新冲突（严守角色视角局限，绝不角色全知）。`;
      suggestNarratorTurn = roll <= 16;
    } else if (roll >= 93) {
      tier = 'crit_success';
      label = '大成功 · 高光破局';
      directive = `命运剧烈正向转折（1d100=${roll}）：在完全符合人物性格与世界观逻辑的前提下，促成极具张力的关键破局或惊艳反转；开启全新主线分支后立刻刹车交还选择权。`;
      triggersBrake = stopOnCrit;
    } else if (roll >= 73) {
      tier = 'minor_boon';
      label = '强力转机';
      directive = `命运明显正向波动（1d100=${roll}）：通过多人物联动或剧中角色出人意料却合情合理的主动决策，将局势推向更有趣、更具看点的新方向。`;
    }
  }

  return {
    roll,
    sides: 100,
    intensity,
    tier,
    label,
    directive,
    triggersBrake,
    suggestNarratorTurn,
  };
}
