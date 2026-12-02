// 퇴직자 개인정보 분리·파기 규칙(순수 함수, 서버 전용).
//
// 퇴직일로부터 보관 기간(기본 36개월, settings.retentionMonths로 12~120개월 조정)이 지난 퇴직자만
// 파기 대상이다. 파기하면 개인 식별·연락·인적 상세 정보는 지우고, 인사 통계와 감사에 필요한
// 골격(사번, 부서·팀, 입퇴사일, 퇴직 사유)만 남긴다. 급여명세서·세무 기록은 별도 컬렉션이라
// 이 함수가 건드리지 않는다(법정 보존 기간을 따르기 위함).
"use strict";

const DEFAULT_RETENTION_MONTHS = 36;

// 달력 날짜 "YYYY-MM-DD"의 y/m/d 성분 — 서버 시간대와 무관하게 비교한다.
function ymd(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  return m ? { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : null;
}
function cmpYmd(a, b) {
  if (a.y !== b.y) return a.y - b.y;
  if (a.m !== b.m) return a.m - b.m;
  return a.d - b.d;
}
// 기준일에 개월 수를 더한 날짜. 말일 보정: 1/31 + 1개월 = 2/말일.
function addMonths(date, months) {
  const total = date.y * 12 + (date.m - 1) + months;
  const y = Math.floor(total / 12), m = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { y, m, d: Math.min(date.d, lastDay) };
}

function retentionMonths(settings) {
  const n = Number(settings?.retentionMonths);
  return Number.isInteger(n) && n >= 12 && n <= 120 ? n : DEFAULT_RETENTION_MONTHS;
}

// 파기 대상 판정. today는 "YYYY-MM-DD"(한국 날짜).
function isPurgeEligible(emp, months, today) {
  if (!emp || emp.active !== false || emp.role === "admin" || emp.piiPurgedAt) return false;
  const retired = ymd(emp.retireDate);
  const now = ymd(today);
  if (!retired || !now) return false;
  return cmpYmd(now, addMonths(retired, months)) >= 0;
}

function purgeCutoff(months, today) {
  const now = ymd(today);
  if (!now) return null;
  const c = addMonths(now, -months);
  return `${String(c.y).padStart(4, "0")}-${String(c.m).padStart(2, "0")}-${String(c.d).padStart(2, "0")}`;
}

// 파기 후 남기는 것: 사번·부서·팀·직급·직책·입사일·퇴직일·퇴직 사유·역할·연차 조정.
// 나머지 개인 정보(이름·연락처·주소·생년월일·학력·경력·사진·연봉·비밀번호·2차 인증 비밀값)는 지운다.
function anonymizeEmployee(emp, { now, actorName }) {
  const label = emp.empNo || `#${emp.id}`;
  const keep = {
    id: emp.id, empNo: emp.empNo, dept: emp.dept, team: emp.team, rank: emp.rank, position: emp.position,
    hire: emp.hire, retireDate: emp.retireDate, retireReason: emp.retireReason, role: emp.role,
    active: false, leaveAdjust: emp.leaveAdjust || [], createdAt: emp.createdAt,
  };
  return {
    ...keep,
    name: `퇴직자(${label})`,
    loginId: `purged-${String(emp.id)}`,
    pw: "",
    twoFactorEnabled: false,
    twoFactorSecret: "",
    authVersion: (Number(emp.authVersion) || 0) + 1,
    piiPurgedAt: now,
    piiPurgedBy: actorName || "",
    updatedAt: now,
  };
}

module.exports = {
  DEFAULT_RETENTION_MONTHS, retentionMonths, isPurgeEligible, purgeCutoff, anonymizeEmployee,
};
