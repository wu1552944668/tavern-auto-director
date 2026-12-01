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

const TWIST_SPARKS = [
  '突如其来的环境或天气变化打破了原有节奏',
  '一件被忽略的小物品、消息或意外来客插入当前场景',
  '原本顺利的计划出现了一个需要即时应对的小乌龙或小阻碍',
  '旁观者或第三方无意间的一句话引发了新的悬念或误会',
  '时间压力或突发状况迫使角色临时调整行动',
];

const BOON_SPARKS = [
  '机缘巧合下发现了一条有用的线索、共同话题或隐藏细节',
  '环境氛围恰到好处地助推了角色之间的默契与进展',
  '原本棘手的小问题意外迎刃而解，甚至带来额外收获',
  '角色灵机一动或恰好遇到善意的助攻，让局势朝有利方向倾斜',
];

const CRIT_FAIL_SPARKS = [
  '发生了一个超出预期的突发危机、重大失误或关键计划受挫',
  '隐藏的矛盾、秘密或外部突发变故突然引爆，局势急转直下',
];

const CRIT_SUCCESS_SPARKS = [
  '迎来令人惊喜的关键突破、绝佳契机或高光转折',
  '意想不到的神来之笔让局势豁然开朗，开启全新的高价值分支',
];

function pickSpark(pool: string[]): string {
  return pool[crypto.randomInt(0, pool.length)];
}

/**
 * Evaluates a 1d100 roll against the selected random event intensity.
 * Supports an optional deterministic `forcedRoll` for unit testing.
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
  let directive = '按原定节拍顺畅自然地推进剧情，无需强行制造意外。';
  let triggersBrake = false;
  let suggestNarratorTurn = false;

  if (intensity === 'low') {
    if (roll <= 6) {
      tier = 'minor_twist';
      label = '日常小插曲';
      directive = `【真随机事件 · 1d100=${roll}（日常小插曲）】${pickSpark(TWIST_SPARKS)}。保持轻松自然，贴合当前世界观。`;
      suggestNarratorTurn = roll <= 2;
    } else if (roll >= 95) {
      tier = 'minor_boon';
      label = '意外小契机';
      directive = `【真随机事件 · 1d100=${roll}（意外小契机）】${pickSpark(BOON_SPARKS)}。自然融入当前互动。`;
    }
  } else if (intensity === 'medium') {
    if (roll <= 5) {
      tier = 'crit_fail';
      label = '大失败 · 突发变故';
      directive = `【真随机大失败 · 1d100=${roll}】${pickSpark(CRIT_FAIL_SPARKS)}。充分演绎意外后果，并在结尾将应对选择权留给主角（本轮结束后应触发刹车）。`;
      triggersBrake = stopOnCrit;
      suggestNarratorTurn = true;
    } else if (roll <= 18) {
      tier = 'minor_twist';
      label = '突发小变故';
      directive = `【真随机事件 · 1d100=${roll}（突发小变故）】${pickSpark(TWIST_SPARKS)}。让角色对这一变化做出真实反应。`;
      suggestNarratorTurn = roll <= 10;
    } else if (roll >= 96) {
      tier = 'crit_success';
      label = '大成功 · 绝佳转折';
      directive = `【真随机大成功 · 1d100=${roll}】${pickSpark(CRIT_SUCCESS_SPARKS)}。演绎高光契机，并在结尾给出值得玩家亲自拍板的新机会（本轮结束后应触发刹车）。`;
      triggersBrake = stopOnCrit;
    } else if (roll >= 83) {
      tier = 'minor_boon';
      label = '意外契机';
      directive = `【真随机事件 · 1d100=${roll}（意外契机）】${pickSpark(BOON_SPARKS)}。`;
    }
  } else {
    // high intensity (Anko / TRPG dramatic mode)
    if (roll <= 8) {
      tier = 'crit_fail';
      label = '大失败 · 高能危机';
      directive = `【真随机大失败 · 1d100=${roll}】${pickSpark(CRIT_FAIL_SPARKS)}。强烈转折后交还控制权给主角（本轮结束后应触发刹车）。`;
      triggersBrake = stopOnCrit;
      suggestNarratorTurn = true;
    } else if (roll <= 28) {
      tier = 'minor_twist';
      label = '意外事件';
      directive = `【真随机事件 · 1d100=${roll}（意外事件）】${pickSpark(TWIST_SPARKS)}。制造鲜明的戏剧张力。`;
      suggestNarratorTurn = roll <= 16;
    } else if (roll >= 93) {
      tier = 'crit_success';
      label = '大成功 · 高光突破';
      directive = `【真随机大成功 · 1d100=${roll}】${pickSpark(CRIT_SUCCESS_SPARKS)}。演绎关键突破后交还控制权给主角（本轮结束后应触发刹车）。`;
      triggersBrake = stopOnCrit;
    } else if (roll >= 73) {
      tier = 'minor_boon';
      label = '意外转机';
      directive = `【真随机事件 · 1d100=${roll}（意外转机）】${pickSpark(BOON_SPARKS)}。`;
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
