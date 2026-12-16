"use strict";
// public/comp-scoring.js(다면평가 점수 계산) 단위 테스트.
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../public/comp-scoring.js");

const items = [
  { id: "v1", cat: "가치역량" }, { id: "v2", cat: "가치역량" },
  { id: "b1", cat: "업무역량" }, { id: "b2", cat: "업무역량" },
  { id: "l1", cat: "리더십 역량" },
];
const r = (group, score) => ({ group, answers: Object.fromEntries(items.map(i => [i.id, score])) });

test("그룹 관계: 본인·상하·팀 동료·팀 동료 외를 구분한다", () => {
  const member = { role: "member", dept: "영업본부", team: "영업1팀" };
  const sameTeam = { role: "member", dept: "영업본부", team: "영업1팀" };
  const otherTeam = { role: "member", dept: "영업본부", team: "영업2팀" };
  const leader = { role: "leader", dept: "영업본부", team: "영업1팀" };
  assert.equal(C.groupOf(member, member, 1, 1), "self");
  assert.equal(C.groupOf(sameTeam, member, 2, 1), "team");
  assert.equal(C.groupOf(otherTeam, member, 3, 1), "crossTeam");
  assert.equal(C.groupOf(leader, member, 4, 1), "boss");
  assert.equal(C.groupOf(member, leader, 1, 4), "boss");
});

test("비율이 없으면 기존처럼 본인을 뺀 균등 평균을 쓴다", () => {
  const responses = [r("team", 5), r("crossTeam", 3), r("self", 1)];
  const { itemAvgs, missingGroups } = C.itemAverages(responses, items, null);
  assert.equal(itemAvgs.v1, 4); // (5+3)/2 — 본인(1)은 제외
  assert.deepEqual(missingGroups, []);
});

test("비율을 주면 그룹 평균을 비율대로 합산한다", () => {
  const responses = [r("team", 5), r("crossTeam", 3), r("boss", 1)];
  const w = { self: 0, team: 50, crossTeam: 30, boss: 20 };
  const { itemAvgs } = C.itemAverages(responses, items, w);
  // (5*50 + 3*30 + 1*20) / 100 = 3.6
  assert.ok(Math.abs(itemAvgs.v1 - 3.6) < 1e-9);
});

test("본인 비율이 0이면 본인 응답은 최종 점수에 영향을 주지 않는다", () => {
  const responses = [r("team", 4), r("self", 1)];
  const w = { self: 0, team: 100, crossTeam: 0, boss: 0 };
  const { itemAvgs } = C.itemAverages(responses, items, w);
  assert.equal(itemAvgs.v1, 4);
});

test("비율을 준 그룹에 응답이 없으면 그 그룹을 빼고 합산하고 누락으로 알려준다", () => {
  const responses = [r("team", 4)];
  const w = { self: 0, team: 60, crossTeam: 20, boss: 20 };
  const { itemAvgs, missingGroups } = C.itemAverages(responses, items, w);
  assert.equal(itemAvgs.v1, 4, "응답이 있는 팀 동료 점수만으로 계산");
  assert.deepEqual(missingGroups.sort(), ["boss", "crossTeam"]);
});

test("잘못된 비율(합계 100 아님, 모르는 그룹, 음수)은 균등 평균으로 되돌린다", () => {
  assert.equal(C.normalizeWeights({ team: 50, boss: 40 }), null, "합계 90");
  assert.equal(C.normalizeWeights({ team: 110, boss: -10 }), null, "범위 밖");
  assert.equal(C.normalizeWeights({ team: 100, unknown: 0 }), null, "모르는 그룹");
  assert.equal(C.normalizeWeights(null), null);
  const ok = C.normalizeWeights({ team: 70, boss: 30 });
  assert.deepEqual(ok, { self: 0, team: 70, crossTeam: 0, boss: 30 });
});

test("카테고리 점수 계산은 기존 공식과 같다(회귀 방지)", () => {
  const avgs = { v1: 4, v2: 4, b1: 3, b2: 3, l1: 5 };
  // 가치 4, 업무 3, 리더십 5 — 가중 30/50/20: (4*30+3*50+5*20)/100*20 = 0.. 계산 확인
  const expected = Math.round(((4 * 30 + 3 * 50 + 5 * 20) / 100 * 20) * 5);
  assert.equal(C.categoryScore(items, avgs, { value: 30, biz: 50, leader: 20 }), expected);
});
