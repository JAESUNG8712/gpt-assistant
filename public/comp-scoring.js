// 다면(역량·리더십) 평가 점수 계산 — 브라우저와 서버가 같은 규칙을 쓰도록 한 곳에 둔다.
// 순수 함수만 있어 화면 상태나 DB에 의존하지 않는다(test/comp-scoring.test.js 참고).
//
// 규칙 요약
//  - 평가자는 응답을 서로 보지 않고 독립적으로 평가한다(승인 단계 없음).
//  - 응답은 평가자 그룹(본인·팀 동료·팀 동료 외·상사·구성원)으로 나뉘고, 인사팀이 정한
//    그룹별 반영 비율(합계 100)로 합산한다. 비율이 없으면 기존처럼 본인을 뺀 균등 평균.
//  - 본인 평가는 반영 비율이 0%이면 최종 점수에 들어가지 않는다.
//  - 비율을 준 그룹에 응답이 하나도 없으면 그 그룹을 빼고 나머지로 합산하고, 누락 그룹을
//    돌려줘 화면이 경고할 수 있게 한다.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.CompScoring = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const GROUPS = ["self", "team", "crossTeam", "boss"];
  const GROUP_LABELS = { self: "본인", team: "팀 동료", crossTeam: "팀 동료 외", boss: "상사·구성원" };
  // 역할 등급: 구성원 < 팀장 < 사업부장. 등급이 다르면 상·하 관계로 본다.
  const ROLE_LEVEL = { member: 0, leader: 1, director: 2 };

  // 평가자와 대상자의 관계로 그룹을 정한다. evaluator/target이 없으면 팀 동료 외로 본다.
  function groupOf(evaluator, target, evaluatorId, targetId) {
    if (String(evaluatorId) === String(targetId)) return "self";
    if (!evaluator || !target) return "crossTeam";
    const a = ROLE_LEVEL[evaluator.role], b = ROLE_LEVEL[target.role];
    if (a !== undefined && b !== undefined && a !== b) return "boss";
    if (evaluator.dept === target.dept && evaluator.team && evaluator.team === target.team) return "team";
    return "crossTeam";
  }

  // 저장된 그룹 비율을 검증한다. 형식이 틀리거나 합계가 100이 아니면 null(= 균등 평균 규칙).
  function normalizeWeights(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = {};
    let sum = 0;
    for (const key of Object.keys(raw)) if (!GROUPS.includes(key)) return null;
    for (const g of GROUPS) {
      const v = Number(raw[g] ?? 0);
      if (!Number.isFinite(v) || v < 0 || v > 100) return null;
      out[g] = v;
      sum += v;
    }
    if (Math.abs(sum - 100) > 0.01) return null;
    return out;
  }

  // responses: [{ group, answers: {문항id: 1~5} }]. items: [{id}] (점수를 낼 문항).
  // 반환: { itemAvgs: {문항id: 평균}, missingGroups: [비율은 있으나 응답이 없는 그룹] }
  function itemAverages(responses, items, rawWeights) {
    const weights = normalizeWeights(rawWeights);
    const itemAvgs = {};
    const missingGroups = [];
    if (!weights) {
      // 기존 규칙: 본인 응답을 제외한 모든 응답의 문항별 균등 평균.
      const usable = responses.filter(r => r.group !== "self");
      for (const item of items) {
        const scores = usable.map(r => r.answers?.[item.id]).filter(s => s != null && s > 0);
        itemAvgs[item.id] = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
      }
      return { itemAvgs, missingGroups };
    }
    for (const g of GROUPS) {
      if (weights[g] > 0 && !responses.some(r => r.group === g)) missingGroups.push(g);
    }
    for (const item of items) {
      let num = 0, den = 0;
      for (const g of GROUPS) {
        if (!(weights[g] > 0)) continue;
        const scores = responses.filter(r => r.group === g).map(r => r.answers?.[item.id]).filter(s => s != null && s > 0);
        if (!scores.length) continue;
        const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
        num += mean * weights[g];
        den += weights[g];
      }
      itemAvgs[item.id] = den ? num / den : 0;
    }
    return { itemAvgs, missingGroups };
  }

  // 문항 평균을 가치·업무·리더십 카테고리로 묶어 100점 환산 점수를 낸다.
  // (기존 calcCompScore의 카테고리 가중 계산을 그대로 옮긴 것 — 결과가 바뀌면 안 된다.)
  function categoryScore(items, itemAvgs, catWeights) {
    const w = catWeights || { value: 0, biz: 0, leader: 0 };
    let valueScore = 0, bizScore = 0, leaderScore = 0, valueCnt = 0, bizCnt = 0, leaderCnt = 0;
    for (const item of items) {
      const s = itemAvgs[item.id] || 0;
      if (item.cat === "가치역량") { valueScore += s; valueCnt++; }
      else if (item.cat && item.cat.includes("리더십")) { leaderScore += s; leaderCnt++; }
      else { bizScore += s; bizCnt++; }
    }
    const vAvg = valueCnt ? valueScore / valueCnt : 0;
    const bAvg = bizCnt ? bizScore / bizCnt : 0;
    const lAvg = leaderCnt ? leaderScore / leaderCnt : 0;
    const weighted = (vAvg * (w.value || 0) + bAvg * (w.biz || 0) + lAvg * (w.leader || 0)) / 100 * 20;
    return Math.round(weighted * 5);
  }

  return { GROUPS, GROUP_LABELS, groupOf, normalizeWeights, itemAverages, categoryScore };
});
