import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import Redis from 'ioredis';
import {
  ActionRowBuilder,
  AuditLogEvent,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ContainerBuilder,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';

const token = process.env.DISCORD_TOKEN?.trim();
const guildId = process.env.GUILD_ID?.trim();
if (!token || !guildId) throw new Error('DISCORD_TOKEN and GUILD_ID are required');

const cfg = {
  roleId: process.env.NEW_CREATOR_ROLE_ID?.trim() || '',
  roleQuery: process.env.NEW_CREATOR_ROLE_QUERY || 'NEW CREATOR',
  qualitySweepMs: Math.max(60000, Number(process.env.QUALITY_SWEEP_MS || 300000)),
  creatorRoleGraceHours: Math.max(1, Number(process.env.CREATOR_ROLE_GRACE_HOURS || 48)),
  invitesChannelId: process.env.INVITES_CHANNEL_ID?.trim() || '',
  invitesChannelName: process.env.INVITES_CHANNEL_NAME || '🎁｜invites',
  landingChannelId: process.env.LANDING_CHANNEL_ID?.trim() || '',
  landingChannelName: process.env.LANDING_CHANNEL_QUERY || 'join',
  memberCountChannelId: process.env.MEMBER_COUNT_CHANNEL_ID?.trim() || '1499031772699299980',
  memberCountMinUpdateMs: Math.max(60000, Number(process.env.MEMBER_COUNT_MIN_UPDATE_MS || 300000)),
  dataDir: path.resolve(process.env.DATA_DIR || './data'),
  port: Number(process.env.PORT || 10000),
  timeZone: process.env.TIME_ZONE || 'Europe/London',
  pollMs: Math.max(5000, Number(process.env.POLL_MS || 5000)),
};

fs.mkdirSync(cfg.dataDir, { recursive: true });
const statePath = path.join(cfg.dataDir, 'state.json');
const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 3 }) : null;
const STATE_KEY = 'fanvue:invite-state:v2';
const INSTANCE_ID = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const blankState = () => ({ links: {}, weeks: {}, referrals: {}, names: {}, baselines: {}, messageId: null, lastWeek: null, courseClicks: 0, lastCourseClickAt: null, courseClickTimes: [], courseClickBaselineClicks: 0, courseClickBaselineAt: null });
let state = blankState();
try { state = { ...blankState(), ...JSON.parse(fs.readFileSync(statePath, 'utf8')) }; } catch {}

function normaliseState() {
  state.links ||= {};
  state.weeks ||= {};
  state.referrals ||= {};
  state.names ||= {};
  state.baselines ||= {};
  state.courseClicks = Math.max(0, Number(state.courseClicks || 0));
  state.lastCourseClickAt ||= null;
  state.courseClickTimes = Array.isArray(state.courseClickTimes)
    ? state.courseClickTimes.filter((x) => Number.isFinite(Date.parse(x))).slice(-5000)
    : [];
  state.courseClickBaselineClicks = Math.max(0, Number(state.courseClickBaselineClicks || 0));
  state.courseClickBaselineAt ||= null;
  if (state.courseClicks > 0 && state.courseClickBaselineClicks === 0 && state.courseClickTimes.length === 0) {
    state.courseClickBaselineClicks = state.courseClicks;
    state.courseClickBaselineAt = state.lastCourseClickAt || new Date().toISOString();
  }
}
normaliseState();

async function loadSharedState() {
  if (!redis) return;
  const raw = await redis.get(STATE_KEY).catch((err) => { console.error('REDIS_LOAD_FAILED', err); return null; });
  if (raw) {
    try { state = { ...blankState(), ...JSON.parse(raw) }; normaliseState(); } catch (err) { console.error('REDIS_STATE_PARSE_FAILED', err); }
  } else {
    await redis.set(STATE_KEY, JSON.stringify(state)).catch((err) => console.error('REDIS_INIT_FAILED', err));
  }
}

async function save() {
  normaliseState();
  try {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  } catch (err) { console.error('LOCAL_STATE_SAVE_FAILED', err); }
  if (redis) await redis.set(STATE_KEY, JSON.stringify(state)).catch((err) => console.error('REDIS_SAVE_FAILED', err));
}

async function acquireLock(name, ttlSeconds = 30) {
  if (!redis) return true;
  const result = await redis.set(`fanvue:lock:${name}`, INSTANCE_ID, 'EX', ttlSeconds, 'NX').catch((err) => { console.error('REDIS_LOCK_FAILED', err); return null; });
  return result === 'OK';
}

async function releaseLock(name) {
  if (!redis) return;
  const key = `fanvue:lock:${name}`;
  const script = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
  await redis.eval(script, 1, key, INSTANCE_ID).catch((err) => console.error('REDIS_UNLOCK_FAILED', err));
}

function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function weekKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: cfg.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short'
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const y = Number(get('year')), m = Number(get('month')), d = Number(get('day'));
  const dayMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const local = new Date(Date.UTC(y, m - 1, d));
  local.setUTCDate(local.getUTCDate() - (dayMap[get('weekday')] ?? 0));
  return local.toISOString().slice(0, 10);
}
const CONTEST_START_WEEK = '2026-11-16';

function contestWeekNumber(wk = weekKey()) {
  const start = Date.parse(`${CONTEST_START_WEEK}T00:00:00Z`);
  const current = Date.parse(`${wk}T00:00:00Z`);
  return Math.max(1, Math.floor((current - start) / (7 * 24 * 60 * 60 * 1000)) + 1);
}

function weekCount(userId, wk = weekKey()) { return Number(state.weeks[wk]?.[userId] || 0); }
function addCount(userId, n, wk = weekKey()) {
  if (!state.weeks[wk]) state.weeks[wk] = {};
  state.weeks[wk][userId] = Math.max(0, Number(state.weeks[wk][userId] || 0) + Number(n || 0));
}

function rollingSevenDayCounts(now = Date.now()) {
  const cutoff = Number(now) - (7 * 24 * 60 * 60 * 1000);
  const counts = {};

  // Referral links are valid for 7 days, so any link created inside the
  // rolling window can only contain invite uses from inside that window.
  for (const link of Object.values(state.links || {})) {
    const createdAt = Number(link.createdAt || 0);
    if (!createdAt || createdAt < cutoff || createdAt > Number(now)) continue;
    const uses = Math.max(0, Number(link.lastUses || 0));
    if (!uses) continue;
    counts[link.referrerId] = Number(counts[link.referrerId] || 0) + uses;
  }

  // Remove referrals that the quality system has explicitly revoked.
  for (const r of Object.values(state.referrals || {})) {
    if (r.status !== 'revoked') continue;
    const joinedAt = Number(r.joinedAt || 0);
    if (!joinedAt || joinedAt < cutoff || joinedAt > Number(now)) continue;
    counts[r.referrerId] = Math.max(0, Number(counts[r.referrerId] || 0) - 1);
  }

  return counts;
}

function revokedByReferrer(userId, wk = weekKey()) {
  return Object.values(state.referrals).filter((r) => r.referrerId === userId && r.week === wk && r.status === 'revoked').length;
}

async function rebuildWeeklyCountsFromDiscord(invites = null, { audit = false } = {}) {
  const wk = weekKey();
  const allInvites = invites || await guild.invites.fetch({ cache: false });
  state.baselines[wk] ||= {};
  const counts = {};
  let activeWeeklyUses = 0;
  let inactiveWeeklyUses = 0;
  let inactiveContributingLinks = 0;
  let appliedRevocations = 0;

  for (const [code, link] of Object.entries(state.links)) {
    const invite = allInvites.get(code);
    const createdWeek = weekKey(new Date(link.createdAt || Date.now()));
    const hasBaseline = state.baselines[wk][code] != null;
    // Expired, exhausted or deleted links still earned their observed uses.
    // Never roll old inactive links into a new contest without a weekly baseline.
    if (!invite && !hasBaseline && createdWeek !== wk) continue;

    const uses = Math.max(0, Number(invite?.uses ?? link.lastUses ?? 0));
    if (!hasBaseline) {
      state.baselines[wk][code] = createdWeek === wk ? 0 : uses;
    }

    const baseline = Number(state.baselines[wk][code] || 0);
    const weeklyUses = Math.max(0, uses - baseline);
    counts[link.referrerId] = Number(counts[link.referrerId] || 0) + weeklyUses;
    if (invite) {
      link.lastUses = uses;
      activeWeeklyUses += weeklyUses;
    } else if (weeklyUses > 0) {
      inactiveWeeklyUses += weeklyUses;
      inactiveContributingLinks++;
    }
  }

  for (const [uid, n] of Object.entries(counts)) {
    const revoked = Math.min(n, revokedByReferrer(uid, wk));
    appliedRevocations += revoked;
    counts[uid] = Math.max(0, n - revoked);
  }

  state.weeks[wk] = counts;
  if (audit) {
    console.log('WEEK_COUNT_RECONCILIATION ' + JSON.stringify({
      week: wk, activeWeeklyUses, inactiveWeeklyUses, inactiveContributingLinks, appliedRevocations,
      netWeeklyUses: Object.values(counts).reduce((sum, n) => sum + n, 0),
      attributedReferrals: Object.values(state.referrals).filter((ref) => ref.week === wk).length,
      topThree: Object.values(counts).filter((n) => n > 0).sort((a, b) => b - a).slice(0, 3)
    }));
  }
  return counts;
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildInvites, GatewayIntentBits.GuildMessages] });
let guild, invitesChannel, landingChannel, creatorRole, memberCountChannel, generalChannel;
let syncing = false;
let refreshTimer = null;
let qualityTimer = null;
let memberCountTimer = null;
let memberCountPendingTimer = null;
let lastMemberCountRenameAt = 0;
let joinQueue = Promise.resolve();



const CREATOR_RANK_IDS = [
  '1539309205364805662', // Elite Creator
  '1431000324864348210', // Legendary Creator
  '1430998390690414592', // Diamond Creator
  '1430998282510929930', // Gold Creator
  '1430998244233838763', // Silver Creator
  '1430978118717538346', // New Creator
];

const GOLD_CREATOR_ID = '1430998282510929930';
const SILVER_CREATOR_ID = '1430998244233838763';
const NEW_CREATOR_ID = '1430978118717538346';
const promotionInFlight = new Set();
let silverRetirementRunning = false;

function eligibleForGold(member, requiredRole) {
  if (!member || member.user?.bot || member.pending) return false;
  return member.roles.cache.has(requiredRole) &&
    !CREATOR_RANK_IDS.slice(0, 4).some(id => member.roles.cache.has(id));
}

async function awardGold(member, requiredRole, reason) {
  if (!eligibleForGold(member, requiredRole) || promotionInFlight.has(member.id)) return false;
  promotionInFlight.add(member.id);
  try {
    // Refresh before changing roles so a concurrent MEE6 promotion cannot be downgraded.
    let fresh = await guild.members.fetch({ user: member.id, force: true });
    if (!eligibleForGold(fresh, requiredRole)) return false;
    const gold = guild.roles.cache.get(GOLD_CREATOR_ID);
    if (!gold?.editable) throw new Error('Gold Creator role is not editable by this bot');
    await fresh.roles.add(GOLD_CREATOR_ID, reason);
    fresh = await guild.members.fetch({ user: member.id, force: true });
    if (!CREATOR_RANK_IDS.slice(0, 4).some(id => fresh.roles.cache.has(id))) {
      throw new Error('Gold or higher role not confirmed after award');
    }
    await normalizeCreatorRanks(fresh, reason);
    return true;
  } finally {
    promotionInFlight.delete(member.id);
  }
}

async function retireSilverCreatorRole() {
  if (silverRetirementRunning || !guild) return;
  const silver = guild.roles.cache.get(SILVER_CREATOR_ID);
  if (!silver) return;
  silverRetirementRunning = true;
  let locked = false;
  let leaseTimer;
  let leaseLost = false;
  const leaseName = 'retire-silver-creator-v1';
  try {
    locked = await acquireLock(leaseName, 120);
    if (!locked) return;
    if (redis) {
      leaseTimer = setInterval(async () => {
        try {
          const renewed = await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], 120) else return 0 end", 1, 'fanvue:lock:' + leaseName, INSTANCE_ID);
          if (renewed !== 1) leaseLost = true;
        } catch { leaseLost = true; }
      }, 30000);
      leaseTimer.unref?.();
    }
    const gold = guild.roles.cache.get(GOLD_CREATOR_ID);
    if (!silver.editable || !gold?.editable) throw new Error('Silver or Gold role is not editable');
    const accessGaps = [];
    if ((silver.permissions.bitfield & ~gold.permissions.bitfield) !== 0n) accessGaps.push({ channel: 'server role permissions' });
    for (const ch of guild.channels.cache.values()) {
      if (!ch.permissionsFor || ch.isThread?.()) continue;
      const silverPermissions = ch.permissionsFor(silver);
      const goldPermissions = ch.permissionsFor(gold);
      if (!silverPermissions?.has(PermissionsBitField.Flags.ViewChannel)) continue;
      if (!goldPermissions || (silverPermissions.bitfield & ~goldPermissions.bitfield) !== 0n) {
        accessGaps.push({ channel: ch.name, id: ch.id });
      }
    }
    if (accessGaps.length) {
      console.warn('SILVER_MIGRATION_BLOCKED ' + JSON.stringify({ reason: 'Gold would lose existing Silver permissions', accessGaps }));
      return;
    }
    // Do not remove a role referenced by an active onboarding or AutoMod configuration.
    const onboarding = await client.rest.get('/guilds/' + guild.id + '/onboarding');
    const onboardingReferences = (onboarding?.prompts || []).some(p => (p.options || []).some(o => (o.role_ids || []).includes(SILVER_CREATOR_ID)));
    const autoMod = await guild.autoModerationRules.fetch();
    const autoModReferences = [...autoMod.values()].some(rule => rule.exemptRoles.has(SILVER_CREATOR_ID) || rule.actions.some(action => action.metadata?.roleId === SILVER_CREATOR_ID));
    if (onboardingReferences || autoModReferences) {
      console.warn('SILVER_MIGRATION_BLOCKED ' + JSON.stringify({ onboardingReferences, autoModReferences }));
      return;
    }
    const members = await guild.members.fetch();
    const holders = [...members.values()].filter(m => m.roles.cache.has(SILVER_CREATOR_ID));
    let upgraded = 0, cleaned = 0, failed = 0;
    console.log('SILVER_MIGRATION_STARTED ' + JSON.stringify({ holders: holders.length }));
    let processed = 0;
    for (const member of holders) {
      if (leaseLost) throw new Error('Migration lease lost; retry will resume remaining members');
      try {
        if (await awardGold(member, SILVER_CREATOR_ID, 'Retire Silver Creator; promote to Gold')) upgraded++;
        else if (!member.user?.bot && CREATOR_RANK_IDS.slice(0, 4).some(id => member.roles.cache.has(id))) {
          if (await normalizeCreatorRanks(member, 'Retire Silver Creator; keep higher rank')) cleaned++;
        }
      } catch (err) {
        failed++;
        console.error('SILVER_MEMBER_MIGRATION_FAILED ' + String(err?.message || err));
      }
      processed++;
      if (processed % 25 === 0) console.log('SILVER_MIGRATION_PROGRESS ' + JSON.stringify({ processed, total: holders.length, upgraded, cleaned, failed }));
    }
    if (leaseLost) throw new Error('Migration lease lost before verification');
    const verified = await guild.members.fetch();
    const remaining = [...verified.values()].filter(m => m.roles.cache.has(SILVER_CREATOR_ID)).length;
    if (remaining || failed) {
      console.warn('SILVER_MIGRATION_INCOMPLETE ' + JSON.stringify({ holders: holders.length, upgraded, cleaned, failed, remaining }));
      return;
    }
    if (leaseLost) throw new Error('Migration lease lost before role deletion');
    await silver.delete('Retire unused Silver Creator rank after verifying all members migrated');
    await guild.roles.fetch();
    console.log('SILVER_MIGRATION_COMPLETE ' + JSON.stringify({ holders: holders.length, upgraded, cleaned, failed, remaining, roleDeleted: !guild.roles.cache.has(SILVER_CREATOR_ID) }));
  } catch (err) {
    console.error('SILVER_MIGRATION_ERROR ' + String(err?.message || err));
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
    if (locked) await releaseLock(leaseName);
    silverRetirementRunning = false;
  }
}

let creatorRankSweepRunning = false;

function memberCreatorRankIds(member) {
  return CREATOR_RANK_IDS.filter((id) => member.roles.cache.has(id));
}

async function normalizeCreatorRanks(member, reason = 'Keep only highest creator rank') {
  if (!member || member.user?.bot) return false;
  const held = memberCreatorRankIds(member);
  if (held.length <= 1) return false;
  const remove = held.slice(1).filter((id) => guild.roles.cache.get(id)?.editable !== false);
  if (!remove.length) return false;
  // Individual DELETE operations avoid replacing unrelated roles during a concurrent promotion.
  for (const id of remove) await member.roles.remove(id, reason);
  console.log('CREATOR_RANK_NORMALIZED ' + JSON.stringify({ memberId: member.id, kept: held[0], removed: remove }));
  return true;
}

async function sweepCreatorRanksOnce() {
  if (creatorRankSweepRunning) return;
  creatorRankSweepRunning = true;
  try {
    const members = await guild.members.fetch();
    let fixed = 0;
    let failed = 0;
    for (const member of members.values()) {
      try {
        if (await normalizeCreatorRanks(member, 'Creator rank cleanup: keep highest creator rank only')) fixed++;
      } catch (err) {
        failed++;
        console.error('CREATOR_RANK_NORMALIZE_FAILED', member.id, err);
      }
    }
    console.log('CREATOR_RANK_SWEEP_COMPLETE ' + JSON.stringify({ scanned: members.size, fixed, failed }));
  } finally {
    creatorRankSweepRunning = false;
  }
}

async function findChannel(id, name) {
  if (id) {
    const byId = await guild.channels.fetch(id).catch(() => null);
    if (byId?.isTextBased?.()) return byId;
  }
  const normalized = value => norm(String(value || '').normalize('NFKD'));
  const q = normalized(name);
  const channels = [...guild.channels.cache.values()].filter(c => c.isTextBased?.() && !c.isThread?.());
  const exact = channels.find(c => normalized(c.name) === q);
  if (exact) return exact;
  if (q === 'join') {
    const join = await guild.channels.fetch('1427337799451021516').catch(() => null);
    if (join?.isTextBased?.()) return join;
  }
  // Recover the existing leaderboard if its channel has been renamed.
  if (q === 'invites' || q.includes('invite')) {
    const candidates = channels.filter(c => /invite|refer|contest|giveaway/.test(normalized(c.name)));
    if (state.messageId) {
      for (const ch of candidates.slice(0, 10)) {
        const msg = await ch.messages.fetch(state.messageId).catch(() => null);
        if (msg?.author?.id === client.user.id) return ch;
      }
    }
    const named = candidates.filter(c => /^(invites?|referrals?|invite and win)$/.test(normalized(c.name)));
    if (named.length === 1) return named[0];
  }
  console.warn('CHANNEL_RESOLUTION_MISSING ' + JSON.stringify({ query: name, configuredId: id || null, candidates: channels.filter(c => /join|invite|refer|contest|giveaway/.test(normalized(c.name))).map(c => ({ id: c.id, name: c.name })) }));
  return null;
}

async function configureGeneralMediaPolicy() {
  generalChannel = guild.channels.cache.get('1427337799451021521')
    || [...guild.channels.cache.values()].find((ch) => ch.isTextBased?.() && norm(ch.name) === 'general')
    || null;

  if (!generalChannel) {
    console.warn('GENERAL_CHANNEL_NOT_FOUND');
    return;
  }

  const staffRoleIds = new Set(['1447969609176318042', '1427337798129680523']);

  // Ordinary members inherit this deny. Staff get an explicit allow below.
  await generalChannel.permissionOverwrites.edit(guild.roles.everyone.id, {
    AttachFiles: false,
  }, { reason: 'Keep #general text-first: block member file and media uploads' });

  // Remove the temporary managed-role overwrite from the verification audit.
  const managedFanvueRoleId = '1499030714341920783';
  if (guild.roles.cache.get(managedFanvueRoleId)?.managed) {
    await generalChannel.permissionOverwrites.edit(managedFanvueRoleId, {
      AttachFiles: null,
    }, { reason: 'Remove temporary managed-role media audit overwrite' }).catch(() => null);
  }

  // Staff remain able to upload when moderation or support needs it.
  for (const roleId of staffRoleIds) {
    if (!guild.roles.cache.has(roleId)) continue;
    await generalChannel.permissionOverwrites.edit(roleId, {
      AttachFiles: true,
    }, { reason: 'Allow staff file uploads in #general' });
  }

  // Clean up temporary creator-rank-specific media overrides from the earlier rollout.
  for (const roleId of CREATOR_RANK_IDS) {
    if (!guild.roles.cache.has(roleId)) continue;
    await generalChannel.permissionOverwrites.edit(roleId, {
      AttachFiles: null,
    }, { reason: 'Use base verified-member media policy for #general' });
  }

  // Remove any old explicit member-role/user allows that could bypass the channel-wide block.
  for (const overwrite of [...generalChannel.permissionOverwrites.cache.values()]) {
    if (overwrite.id === guild.roles.everyone.id || staffRoleIds.has(overwrite.id)) continue;
    if (!overwrite.allow.has(PermissionsBitField.Flags.AttachFiles)) continue;

    if (overwrite.type === 0) {
      const role = guild.roles.cache.get(overwrite.id);
      if (role?.managed) continue;
    }

    await generalChannel.permissionOverwrites.edit(overwrite.id, {
      AttachFiles: null,
    }, { reason: 'Prevent non-staff #general upload bypass' });
  }

  console.log('GENERAL_MEDIA_POLICY ' + JSON.stringify({
    id: generalChannel.id,
    name: generalChannel.name,
    everyoneAttachFilesDenied: generalChannel.permissionOverwrites.cache.get(guild.roles.everyone.id)?.deny.has(PermissionsBitField.Flags.AttachFiles) === true,
    staffAttachFilesAllowed: [...staffRoleIds].filter((id) => guild.roles.cache.has(id)).every((id) =>
      generalChannel.permissionsFor(guild.roles.cache.get(id))?.has(PermissionsBitField.Flags.AttachFiles)
    ),
    explicitContentFilter: guild.explicitContentFilter
  }));
}

async function configureCreationsPolicy() {
  const creations = [...guild.channels.cache.values()].find((ch) => ch.isTextBased?.() && norm(ch.name) === 'creations') || null;
  if (!creations) {
    console.warn('CREATIONS_CHANNEL_NOT_FOUND');
    return;
  }

  const normalUse = {
    ViewChannel: true,
    SendMessages: true,
    AttachFiles: true,
    EmbedLinks: true,
    AddReactions: true,
    ReadMessageHistory: true,
    CreatePublicThreads: true,
    CreatePrivateThreads: true,
    SendMessagesInThreads: true,
  };

  for (const roleId of CREATOR_RANK_IDS) {
    if (!guild.roles.cache.has(roleId)) continue;
    await creations.permissionOverwrites.edit(roleId, normalUse, {
      reason: 'Restore normal creator posting, media and thread access in #creations'
    });
  }

  console.log('CREATIONS_POLICY_RESTORED ' + JSON.stringify({
    id: creations.id,
    roleCount: CREATOR_RANK_IDS.filter((id) => guild.roles.cache.has(id)).length,
    text: true,
    media: true,
    threads: true,
    threadReplies: true
  }));
}






async function configureHangoutChannel() {
  if (!memberCountChannel) return;

  const hangoutName = `🎙️ ${Number(guild?.memberCount || 0).toLocaleString('en-GB')} Members`;

  if (memberCountChannel.parentId) {
    memberCountChannel = await memberCountChannel.setParent(null, {
      lockPermissions: false,
      reason: 'Keep Hangout as standalone top-level voice channel'
    });
  }

  if (memberCountChannel.name !== hangoutName) {
    memberCountChannel = await memberCountChannel.setName(
      hangoutName,
      'Show live member count on public voice channel'
    );
  }

  const general = guild.channels.cache.get('1427337799451021521')
    || [...guild.channels.cache.values()].find((c) => c.name === '💬｜general');

  if (!general) throw new Error('Could not resolve #general for Hangout visibility sync');

  const viewerOverwrites = [...general.permissionOverwrites.cache.values()]
    .filter((o) => o.allow.has(PermissionsBitField.Flags.ViewChannel));

  const permissionEntries = [
    {
      id: guild.roles.everyone.id,
      allow: [PermissionsBitField.Flags.Connect],
      deny: [PermissionsBitField.Flags.ViewChannel],
    },
    ...viewerOverwrites.map((o) => ({
      id: o.id,
      type: o.type,
      allow: [PermissionsBitField.Flags.ViewChannel],
    })),
    {
      id: '1540566862709137440',
      type: 0,
      deny: [PermissionsBitField.Flags.SendMessages],
    },
  ];

  await memberCountChannel.permissionOverwrites.set(
    permissionEntries,
    'Keep Hangout hidden until verification while preserving normal voice access'
  );

  memberCountChannel = await memberCountChannel.setPosition(0, {
    reason: 'Keep Hangout as top standalone voice channel'
  });

  const verifiedChecks = viewerOverwrites.map((o) => {
    const role = guild.roles.cache.get(o.id);
    return role ? {
      id: role.id,
      name: role.name,
      view: memberCountChannel.permissionsFor(role)?.has(PermissionsBitField.Flags.ViewChannel) ?? null,
      connect: memberCountChannel.permissionsFor(role)?.has(PermissionsBitField.Flags.Connect) ?? null
    } : null;
  }).filter(Boolean);

  console.log('HANGOUT_VERIFIED ' + JSON.stringify({
    id: memberCountChannel.id,
    name: memberCountChannel.name,
    parentId: memberCountChannel.parentId,
    position: memberCountChannel.rawPosition ?? memberCountChannel.position,
    everyoneView: memberCountChannel.permissionsFor(guild.roles.everyone)?.has(PermissionsBitField.Flags.ViewChannel) ?? null,
    everyoneConnect: memberCountChannel.permissionsFor(guild.roles.everyone)?.has(PermissionsBitField.Flags.Connect) ?? null,
    verifiedChecks,
    connectedMembers: [...memberCountChannel.members.values()].map((m) => ({ id: m.id, name: m.displayName }))
  }));
}

async function updateVoiceMemberCount(force = false) {
  if (!memberCountChannel) return;

  const freshGuild = await client.guilds.fetch(guildId).catch(() => null);
  if (freshGuild) guild.memberCount = freshGuild.memberCount;

  const wanted = `🎙️ ${Number(guild?.memberCount || 0).toLocaleString('en-GB')} Members`;
  if (memberCountChannel.name === wanted) return;

  const now = Date.now();
  const remaining = cfg.memberCountMinUpdateMs - (now - lastMemberCountRenameAt);

  if (!force && remaining > 0) {
    if (!memberCountPendingTimer) {
      memberCountPendingTimer = setTimeout(() => {
        memberCountPendingTimer = null;
        updateVoiceMemberCount(true).catch((err) => console.error('VOICE_COUNT_UPDATE_FAILED', err));
      }, remaining);
      memberCountPendingTimer.unref?.();
    }
    return;
  }

  memberCountChannel = await memberCountChannel.setName(
    wanted,
    'Keep live member count visible on voice channel'
  );
  lastMemberCountRenameAt = Date.now();
  console.log('VOICE_COUNT_CHANNEL ' + wanted);
}

function queueVoiceMemberCountUpdate() {
  updateVoiceMemberCount(false).catch((err) => console.error('VOICE_COUNT_UPDATE_FAILED', err));
}

async function resolveCreatorRole() {
  await guild.roles.fetch();
  if (cfg.roleId) return guild.roles.cache.get(cfg.roleId) || await guild.roles.fetch(cfg.roleId).catch(() => null);
  const exact = [...guild.roles.cache.values()].filter((r) => !r.managed && norm(r.name) === norm(cfg.roleQuery));
  if (exact.length === 1) return exact[0];
  const wanted = norm(cfg.roleQuery).split(' ').filter(Boolean);
  const fuzzy = [...guild.roles.cache.values()].filter((r) => {
    if (r.managed) return false;
    const name = norm(r.name);
    return wanted.every((w) => name.includes(w));
  });
  return fuzzy.length === 1 ? fuzzy[0] : null;
}

function revokedCount(userId, wk = weekKey()) {
  return Object.values(state.referrals).filter((r) => r.referrerId === userId && r.week === wk && r.status === 'revoked').length;
}

function cleanLeaderboardName(value) {
  return String(value || '').replace(/[\r\n`*_~|>]/g, '').trim().slice(0, 40);
}

async function resolveLeaderboardName(userId) {
  const member = await guild.members.fetch(userId).catch(() => null);
  const user = member?.user || await client.users.fetch(userId).catch(() => null);
  const liveName = cleanLeaderboardName(member?.displayName || user?.globalName || user?.username);
  if (liveName) {
    state.names[userId] = liveName;
    save();
    return liveName;
  }
  return cleanLeaderboardName(state.names[userId]) || ('Creator ' + String(userId).slice(-4));
}

function extractAuditCode(entry) {
  const t = entry?.target;
  if (typeof t?.code === 'string') return t.code;
  if (typeof t?.id === 'string' && !/^\d{15,22}$/.test(t.id)) return t.id;
  for (const c of entry?.changes || []) {
    if (c?.key === 'code' && typeof (c.new ?? c.old) === 'string') return c.new ?? c.old;
  }
  return null;
}

async function recoverMappings(invites) {
  if (!guild.members.me.permissions.has('ViewAuditLog')) return 0;
  const active = new Set([...invites.keys()]);
  let recovered = 0;
  let before;
  for (let page = 0; page < 5; page++) {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.InviteCreate, limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!logs) break;
    const entries = [...logs.entries.values()];
    if (!entries.length) break;
    for (const e of entries) {
      const reason = String(e.reason || '');
      const match = reason.match(/Academy referral link for .*\((\d{15,22})\)\s*$/);
      if (!match) continue;
      const code = extractAuditCode(e);
      if (!code || !active.has(code) || state.links[code]) continue;
      state.links[code] = { referrerId: match[1], createdAt: e.createdTimestamp || Date.now(), lastUses: 0 };
      recovered++;
    }
    before = entries.at(-1)?.id;
    if (entries.length < 100 || !before) break;
  }
  if (recovered) save();
  return recovered;
}

function topInviters(wk = weekKey()) {
  return Object.entries(state.weeks[wk] || {}).filter(([, n]) => Number(n) > 0)
    .sort((a, b) => b[1] - a[1]).slice(0, 3);
}

async function leaderboardPayload() {
  const wk = weekKey();
  const weekNo = contestWeekNumber(wk);
  const rows = topInviters(wk);
  const medals = ['1️⃣', '2️⃣', '3️⃣'];
  const labels = ['1ST', '2ND', '3RD'];
  const podium = (await Promise.all([0,1,2].map(async (i) => {
    const row = rows[i];
    if (!row) return `${medals[i]} **${labels[i]}**  ·  **0 invites**`;
    const [uid, count] = row;
    const name = await resolveLeaderboardName(uid);
    return `${medals[i]} **${labels[i]}**  **${name}**  ·  **${count} invite${count === 1 ? '' : 's'}**`;
  }))).join('\n');

  const c = new ContainerBuilder().setAccentColor(0x75FB4C);
  const icon = guild.iconURL({ size: 128 });
  if (icon) {
    c.addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`# 💚 INVITE & WIN · WEEK ${weekNo}`),
        new TextDisplayBuilder().setContent(`Invite creators to the **Fanvue AI Creator Academy** and climb the live **Week ${weekNo}** leaderboard.`)
      )
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(icon).setDescription('Fanvue AI Creator Academy'))
    );
  } else {
    c.addTextDisplayComponents(new TextDisplayBuilder().setContent(`# 💚 INVITE & WIN · WEEK ${weekNo}\nInvite creators to the **Fanvue AI Creator Academy** and climb the live **Week ${weekNo}** leaderboard.`));
  }
  c.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
  c.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`## 🏆 LEADERBOARD\n${podium}`),
    new TextDisplayBuilder().setContent('**🎁 The top inviter each week wins a prize.**'),
  );
  c.addSeparatorComponents(new SeparatorBuilder().setDivider(false).setSpacing(SeparatorSpacingSize.Small));
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ref:get').setLabel('GET MY INVITE LINK').setEmoji('🔗').setStyle(ButtonStyle.Success)
  ));
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ref:stats').setLabel('MY STATS').setEmoji('📊').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ref:rewards').setLabel('REWARDS').setEmoji('🎁').setStyle(ButtonStyle.Secondary)
  ));
  return { flags: MessageFlags.IsComponentsV2, components: [c], allowedMentions: { parse: [] } };
}

async function findLeaderboardMessage() {
  if (state.messageId) {
    const m = await invitesChannel.messages.fetch(state.messageId).catch(() => null);
    if (m) return m;
  }
  const recent = await invitesChannel.messages.fetch({ limit: 100 });
  const candidates = [...recent.values()].filter((m) => m.author.id === client.user.id);
  const found = candidates.find((m) => /INVITE & (?:WIN|EARN)/.test(JSON.stringify(m.components))) || null;
  if (found) { state.messageId = found.id; save(); }
  return found;
}

function logLeaderboardMessage(message) {
  const text = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.content === 'string') text.push(value.content);
    for (const child of Object.values(value)) if (child && typeof child === 'object') visit(child);
  }
  visit(JSON.parse(JSON.stringify(message.components)));
  const podium = text.find((line) => line.startsWith('## 🏆 LEADERBOARD\n'));
  const rows = podium?.split('\n').slice(1) || [];
  const prizeWording = text.includes('**🎁 The top inviter each week wins a prize.**');
  if (rows.length !== 3 || !rows.every((row, i) => row.includes(['1ST','2ND','3RD'][i])) || !prizeWording) {
    console.warn('LEADERBOARD_VERIFICATION_FAILED ' + JSON.stringify({ messageId: message.id, rowCount: rows.length, prizeWording }));
    return;
  }
  console.log('LEADERBOARD_VERIFIED ' + JSON.stringify({ messageId: message.id, rows, prizeWording }));
}

async function updateLeaderboard(force = false) {
  if (!invitesChannel) return;
  const wk = weekKey();
  let m = await findLeaderboardMessage();
  if (!m) {
    m = await invitesChannel.send(await leaderboardPayload());
    state.messageId = m.id;
    logLeaderboardMessage(m);
    await save();
    return;
  }
  if (force || state.lastWeek !== wk) {
    m = await m.edit(await leaderboardPayload());
    logLeaderboardMessage(m);
  }
  state.lastWeek = wk;
  await save();
}


async function consumeInviteDelta(member) {
  const invites = await guild.invites.fetch({ cache: false });
  await recoverMappings(invites);
  const candidates = [];
  for (const invite of invites.values()) {
    const link = state.links[invite.code];
    if (!link) continue;
    const uses = Number(invite.uses || 0);
    const prev = Number(link.lastUses || 0);
    const delta = uses - prev;
    if (delta > 0) candidates.push({ invite, link, delta });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.delta - a.delta || a.invite.code.localeCompare(b.invite.code));
  const chosen = candidates[0];
  chosen.link.lastUses = Number(chosen.link.lastUses || 0) + 1;
  await save();
  if (candidates.length > 1) console.warn(`Invite attribution ambiguous for ${member.id}; chose ${chosen.invite.code}`);
  return { code: chosen.invite.code, referrerId: chosen.link.referrerId };
}

async function processJoin(member) {
  if (member.guild.id !== guildId) return;
  if (!(await acquireLock(`join:${member.id}`, 120))) return;
  await loadSharedState();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const used = await consumeInviteDelta(member);
  if (!used) return;

  if (member.user.bot) {
    console.log(`Ignored bot referral ${member.id}`);
    return;
  }
  if (state.referrals[member.id]) {
    console.log(`Ignored repeat/rejoin referral ${member.id}`);
    return;
  }

  const wk = weekKey(new Date(member.joinedTimestamp || Date.now()));
  state.referrals[member.id] = {
    memberId: member.id,
    referrerId: used.referrerId,
    code: used.code,
    joinedAt: member.joinedTimestamp || Date.now(),
    accountCreatedAt: member.user.createdTimestamp || 0,
    week: wk,
    status: 'counted',
    reason: null,
  };
  await save();
  await syncInviteCounters();
  console.log(`COUNTED ${member.id} -> ${used.referrerId}`);
}

async function revokeReferral(memberId, reason) {
  const r = state.referrals[memberId];
  if (!r || r.status !== 'counted') return false;
  r.status = 'revoked';
  r.reason = reason;
  r.revokedAt = Date.now();
  await save();
  await syncInviteCounters();
  console.log(`REVOKED ${memberId} -> ${r.referrerId}: ${reason}`);
  return true;
}

async function qualitySweep() {
  const now = Date.now();
  for (const r of Object.values(state.referrals)) {
    if (r.status !== 'counted') continue;
    const member = await guild.members.fetch(r.memberId).catch(() => null);
    if (!member) {
      await revokeReferral(r.memberId, 'left server');
      continue;
    }
    const ageMs = now - Number(r.joinedAt || now);
    if (ageMs >= 24 * 3600000 && member.pending === true) {
      await revokeReferral(r.memberId, 'still pending server screening after 24h');
      continue;
    }
    if (ageMs >= cfg.creatorRoleGraceHours * 3600000) {
      const hasMeaningfulRole = member.roles.cache.some((role) => role.id !== guild.id && !role.managed);
      if (!hasMeaningfulRole) {
        await revokeReferral(r.memberId, `no qualifying server role after ${cfg.creatorRoleGraceHours}h`);
      }
    }
  }
}

async function syncInviteCounters({ bootstrap = false } = {}) {
  if (syncing) return;
  if (!(await acquireLock('invite-sync', 30))) return;
  syncing = true;
  try {
    await loadSharedState();
    const invites = await guild.invites.fetch({ cache: false });
    if (bootstrap || Object.keys(state.links).length === 0) await recoverMappings(invites);

    const currentWeek = weekKey();
    const previousWeek = state.lastWeek;
    const before = JSON.stringify(state.weeks[currentWeek] || {});
    await rebuildWeeklyCountsFromDiscord(invites, { audit: bootstrap });
    const after = JSON.stringify(state.weeks[currentWeek] || {});
    const weekChanged = previousWeek !== currentWeek;
    state.lastWeek = currentWeek;
    await save();

    if (bootstrap || weekChanged || before !== after) {
      console.log('LIVE_WEEK_COUNTS ' + JSON.stringify({ week: currentWeek, weekNo: contestWeekNumber(currentWeek), counts: JSON.parse(after) }));
      await updateLeaderboard(true);
    }
  } finally {
    syncing = false;
    await releaseLock('invite-sync');
  }
}

async function getOrCreateLink(user) {
  if (!landingChannel) throw new Error('Referral landing channel unavailable');
  const displayName = cleanLeaderboardName(user.globalName || user.username);
  if (displayName) {
    state.names[user.id] = displayName;
    save();
  }
  const invites = await guild.invites.fetch({ cache: false });
  for (const [code, link] of Object.entries(state.links)) {
    if (link.referrerId !== user.id) continue;
    const i = invites.get(code);
    if (i) return i.url;
  }
  const i = await landingChannel.createInvite({ maxAge: 604800, maxUses: 50, unique: true, reason: `Academy referral link for ${user.username} (${user.id})` });
  state.links[i.code] = { referrerId: user.id, createdAt: Date.now(), lastUses: Number(i.uses || 0) };
  save();
  return i.url;
}


const SERVER_RULES = [
  'Be respectful. No harassment, hate speech, threats or bullying.',
  'Keep public channels SFW. No nudity, explicit sexual content or graphic violence.',
  'No scams, phishing, malware, stolen content or illegal activity.',
  'Sharing relevant tools, apps & projects is fine. No spam, repeated ads or unsolicited sales DMs.',
  'Keep posts in the right channel and avoid flooding chats.',
];

async function syncMemberVerificationRules() {
  try {
    const current = await client.rest.get(`/guilds/${guild.id}/member-verification`);
    const currentValues = current?.form_fields?.[0]?.values || [];

    if (JSON.stringify(currentValues) !== JSON.stringify(SERVER_RULES)) {
      await client.rest.patch(`/guilds/${guild.id}/member-verification`, {
        body: {
          form_fields: [{
            field_type: 'TERMS',
            label: 'Read and agree to the server rules',
            description: null,
            required: true,
            values: SERVER_RULES,
          }]
        },
        reason: 'Keep Fanvue AI membership screening rules current'
      });
      console.log('MEMBER_VERIFICATION_RULES_UPDATED ' + JSON.stringify(SERVER_RULES));
    } else {
      console.log('MEMBER_VERIFICATION_RULES_ALREADY_CURRENT');
    }
  } catch (err) {
    console.error('MEMBER_VERIFICATION_RULES_UPDATE_FAILED', err?.rawError || err?.message || err);
  }
}

const COURSE_TRACK_URL = 'https://fanvue-academy-invite-bot.onrender.com/course';
const COURSE_DESTINATION = 'https://fanvueaicreatoracademy.com/?utm_source=discord&utm_medium=community&utm_campaign=free_course&utm_content=start_free_course';
const NETLIFY_COURSE_BEACON = 'https://elegant-swan-98c20a.netlify.app/?source=discord-free-course';

async function ensureTrackedFreeCourseButton() {
  const ch = guild.channels.cache.get('1538918064773537874');
  if (!ch?.isTextBased?.()) {
    console.warn('FREE_COURSE_CHANNEL_NOT_FOUND');
    return;
  }

  const messageId = '1572370131747741726';
  const msg = await ch.messages.fetch(messageId).catch(() => null);
  if (!msg) {
    console.warn('FREE_COURSE_MESSAGE_NOT_FOUND');
    return;
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('START FREE COURSE')
      .setStyle(ButtonStyle.Link)
      .setURL(COURSE_TRACK_URL)
  );

  const currentUrl = msg.components?.[0]?.components?.[0]?.url || '';
  if (currentUrl !== COURSE_TRACK_URL) {
    await msg.edit({ components: [row] });
    console.log('FREE_COURSE_TRACKING_BUTTON_UPDATED ' + JSON.stringify({
      channelId: ch.id,
      messageId: msg.id,
      url: COURSE_TRACK_URL
    }));
  } else {
    console.log('FREE_COURSE_TRACKING_BUTTON_ALREADY_CURRENT');
  }
}

function recordCourseClick() {
  const now = new Date().toISOString();
  state.courseClicks = Number(state.courseClicks || 0) + 1;
  state.lastCourseClickAt = now;
  state.courseClickTimes ||= [];
  state.courseClickTimes.push(now);
  const keepAfter = Date.now() - 8 * 24 * 60 * 60 * 1000;
  state.courseClickTimes = state.courseClickTimes.filter((x) => Date.parse(x) >= keepAfter);
  save();

  // Netlify records this unique 200 request in Observability. Fire-and-forget
  // so tracking can never slow or block the member's course redirect.
  void fetch(NETLIFY_COURSE_BEACON, {
    method: 'HEAD',
    headers: { 'user-agent': 'Fanvue-Academy-Course-Tracker/1.0' },
    signal: AbortSignal.timeout(5000)
  }).catch((err) => console.error('COURSE_NETLIFY_BEACON_FAILED', String(err?.message || err)));

  console.log('COURSE_CLICK ' + JSON.stringify({
    total: state.courseClicks,
    at: state.lastCourseClickAt
  }));
}


const TOOLS_CHANNEL_ID = '1500813243692617789';
const OLD_TOOLS_MESSAGE_ID = '1500818505598107730';
const TOOLS_MESSAGE_MARKER = 'AI CREATOR TOOLS';

function toolsMessagePayload() {
  const card = new ContainerBuilder().setAccentColor(0x75FB4C);
  const icon = guild.iconURL({ size: 128 });

  if (icon) {
    card.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent('# 🛠️ AI CREATOR TOOLS'),
          new TextDisplayBuilder().setContent('Useful tools & resources to create, grow & monetise your AI creator.')
        )
        .setThumbnailAccessory(
          new ThumbnailBuilder()
            .setURL(icon)
            .setDescription('Fanvue AI Creator Academy')
        )
    );
  } else {
    card.addTextDisplayComponents(
      new TextDisplayBuilder().setContent('# 🛠️ AI CREATOR TOOLS\nUseful tools & resources to create, grow & monetise your AI creator.')
    );
  }

  card.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  card.addTextDisplayComponents(
    new TextDisplayBuilder().setContent('## ⚡ CREATE\n**Creator in Seconds**\nStart creating your AI influencer with a simple guided setup.'),
    new TextDisplayBuilder().setContent('## 💚 FANVUE TOOLS\n**Fanvue App Store**\nExplore approved tools for content, scheduling, engagement, revenue & analytics.'),
    new TextDisplayBuilder().setContent('## 🎓 LEARN\n**Free AI Creator Course**\nFollow the full starter course from setup to launch.')
  );

  card.addSeparatorComponents(
    new SeparatorBuilder().setDivider(false).setSpacing(SeparatorSpacingSize.Small)
  );

  card.addActionRowComponents(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel('CREATOR IN SECONDS')
        .setEmoji('⚡')
        .setStyle(ButtonStyle.Link)
        .setURL('https://creatorinseconds.com'),
      new ButtonBuilder()
        .setLabel('FANVUE APP STORE')
        .setEmoji('💚')
        .setStyle(ButtonStyle.Link)
        .setURL('https://www.fanvue.com/apps')
    )
  );

  card.addActionRowComponents(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel('START FREE COURSE')
        .setEmoji('🎓')
        .setStyle(ButtonStyle.Link)
        .setURL(COURSE_TRACK_URL)
    )
  );

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [card],
    allowedMentions: { parse: [] }
  };
}

async function syncToolsMessage() {
  const ch = guild.channels.cache.get(TOOLS_CHANNEL_ID) || await guild.channels.fetch(TOOLS_CHANNEL_ID).catch(() => null);
  if (!ch?.isTextBased?.()) {
    console.warn('TOOLS_CHANNEL_NOT_FOUND');
    return;
  }

  const recent = await ch.messages.fetch({ limit: 25 }).catch(() => null);
  let current = recent
    ? [...recent.values()].find((m) =>
        m.author?.id === client.user.id &&
        JSON.stringify(m.components || []).includes(TOOLS_MESSAGE_MARKER)
      )
    : null;

  if (current) {
    await current.edit(toolsMessagePayload());
  } else {
    current = await ch.send(toolsMessagePayload());
  }

  const old = await ch.messages.fetch(OLD_TOOLS_MESSAGE_ID).catch(() => null);
  if (old && old.id !== current.id) {
    let temporaryManageMessages = false;
    let canManage = ch.permissionsFor(guild.members.me)?.has(PermissionsBitField.Flags.ManageMessages) === true;

    if (!canManage) {
      try {
        await ch.permissionOverwrites.edit(guild.members.me.id, {
          ManageMessages: true,
        }, { reason: 'Temporarily remove superseded tools post' });
        temporaryManageMessages = true;
        canManage = ch.permissionsFor(guild.members.me)?.has(PermissionsBitField.Flags.ManageMessages) === true;
      } catch (err) {
        console.warn('TOOLS_TEMP_MANAGE_MESSAGES_FAILED', err?.message || err);
      }
    }

    if (canManage) {
      await old.delete().catch((err) => console.warn('OLD_TOOLS_MESSAGE_DELETE_FAILED', err?.message || err));
    } else {
      console.warn('OLD_TOOLS_MESSAGE_LEFT_IN_PLACE_NO_MANAGE_MESSAGES');
    }

    if (temporaryManageMessages) {
      await ch.permissionOverwrites.edit(guild.members.me.id, {
        ManageMessages: null,
      }, { reason: 'Remove temporary tools cleanup permission' }).catch((err) =>
        console.warn('TOOLS_TEMP_PERMISSION_CLEANUP_FAILED', err?.message || err)
      );
    }
  }

  console.log('TOOLS_MESSAGE_CURRENT ' + JSON.stringify({
    channelId: ch.id,
    messageId: current.id,
    oldMessageRemoved: !(await ch.messages.fetch(OLD_TOOLS_MESSAGE_ID).catch(() => null))
  }));
}


const SUPPORT_CHANNEL_ID = '1539322745815437475';
const OLD_SUPPORT_INFO_MESSAGE_ID = '1557469053487022110';
const TICKET_TOOL_PANEL_ID = '1539448848164851745';
const SUPPORT_INFO_MARKER = 'SUPPORT';

function supportInfoPayload() {
  const card = new ContainerBuilder().setAccentColor(0x75FB4C);
  const icon = guild.iconURL({ size: 128 });

  if (icon) {
    card.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent('# 🆘 SUPPORT'),
          new TextDisplayBuilder().setContent('Help with the **Fanvue AI Creator Academy**, Discord & AI creator setup.')
        )
        .setThumbnailAccessory(
          new ThumbnailBuilder()
            .setURL(icon)
            .setDescription('Fanvue AI Creator Academy')
        )
    );
  } else {
    card.addTextDisplayComponents(
      new TextDisplayBuilder().setContent('# 🆘 SUPPORT\nHelp with the **Fanvue AI Creator Academy**, Discord & AI creator setup.')
    );
  }

  card.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
  );

  card.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      '• **Not for Fanvue account or platform support.** For login, verification, payouts, billing or account issues, use official Fanvue Support.\n' +
      '• For Academy, Discord or AI creator help, use the **ticket button above**.\n' +
      '• Add key details or screenshots so we can help faster.'
    )
  );

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [card],
    allowedMentions: { parse: [] }
  };
}


async function syncSupportInfoPanel() {
  const ch = guild.channels.cache.get(SUPPORT_CHANNEL_ID) || await guild.channels.fetch(SUPPORT_CHANNEL_ID).catch(() => null);
  if (!ch?.isTextBased?.()) {
    console.warn('SUPPORT_CHANNEL_NOT_FOUND');
    return;
  }

  const recent = await ch.messages.fetch({ limit: 25 }).catch(() => null);
  let info = recent
    ? [...recent.values()].find((m) =>
        m.author?.id === client.user.id &&
        JSON.stringify(m.components || []).includes(SUPPORT_INFO_MARKER)
      )
    : null;

  if (info) {
    await info.edit(supportInfoPayload());
  } else {
    info = await ch.send(supportInfoPayload());
  }

  // Keep the Ticket Tool panel untouched. It remains the single functional
  // button for opening support tickets.
  const ticketPanel = await ch.messages.fetch(TICKET_TOOL_PANEL_ID).catch(() => null);

  const oldInfo = await ch.messages.fetch(OLD_SUPPORT_INFO_MESSAGE_ID).catch(() => null);
  if (oldInfo && oldInfo.id !== info.id) {
    let temporaryManageMessages = false;
    let canManage = ch.permissionsFor(guild.members.me)?.has(PermissionsBitField.Flags.ManageMessages) === true;

    if (!canManage) {
      try {
        await ch.permissionOverwrites.edit(guild.members.me.id, {
          ManageMessages: true,
        }, { reason: 'Temporarily replace old support info message' });
        temporaryManageMessages = true;
        canManage = ch.permissionsFor(guild.members.me)?.has(PermissionsBitField.Flags.ManageMessages) === true;
      } catch (err) {
        console.warn('SUPPORT_TEMP_MANAGE_MESSAGES_FAILED', err?.message || err);
      }
    }

    if (canManage) {
      await oldInfo.delete().catch((err) => console.warn('OLD_SUPPORT_INFO_DELETE_FAILED', err?.message || err));
    }

    if (temporaryManageMessages) {
      await ch.permissionOverwrites.edit(guild.members.me.id, {
        ManageMessages: null,
      }, { reason: 'Remove temporary support cleanup permission' }).catch((err) =>
        console.warn('SUPPORT_TEMP_PERMISSION_CLEANUP_FAILED', err?.message || err)
      );
    }
  }

  console.log('SUPPORT_INFO_PANEL_CURRENT ' + JSON.stringify({
    channelId: ch.id,
    infoMessageId: info.id,
    oldInfoRemoved: !(await ch.messages.fetch(OLD_SUPPORT_INFO_MESSAGE_ID).catch(() => null)),
    ticketPanelPreserved: Boolean(ticketPanel),
    infoPanelHasButtons: false
  }));
}


async function removeFiveMinuteTypingRequirement() {
  if (guild.verificationLevel === 2) {
    await guild.setVerificationLevel(1, 'Remove 5-minute account-age typing requirement; retain verified-email requirement');
    console.log('VERIFICATION_LEVEL_CHANGED 2 -> 1');
  } else {
    console.log('VERIFICATION_LEVEL_ALREADY ' + guild.verificationLevel);
  }
}





client.once('clientReady', async () => {
  guild = await client.guilds.fetch(guildId);
  await loadSharedState();
  await removeFiveMinuteTypingRequirement();
  await guild.channels.fetch();
  await guild.roles.fetch();
  await syncSupportInfoPanel();
  await syncToolsMessage();
  await ensureTrackedFreeCourseButton();
  await syncMemberVerificationRules();
  await configureGeneralMediaPolicy();
  await configureCreationsPolicy();
  invitesChannel = await findChannel(cfg.invitesChannelId, cfg.invitesChannelName);
  landingChannel = await findChannel(cfg.landingChannelId, cfg.landingChannelName);
  memberCountChannel = await guild.channels.fetch('1572455999158231260').catch(() => null);
  if (!memberCountChannel) {
    memberCountChannel = [...guild.channels.cache.values()].find((c) =>
      (c.type === 2 || c.type === 13) && (/^🎙️\s[\d,]+(?:\sMembers)?$/.test(c.name) || c.name === '🎙️ // 𝗛𝗔𝗡𝗚𝗢𝗨𝗧' || /^Members:/i.test(c.name))
    ) || null;
  }
  console.log('INVITE_CHANNELS_RESOLVED ' + JSON.stringify({ invites: invitesChannel ? { id: invitesChannel.id, name: invitesChannel.name } : null, landing: landingChannel ? { id: landingChannel.id, name: landingChannel.name } : null }));
  if (!invitesChannel || !landingChannel) console.warn('INVITE_CHANNEL_CONFIGURATION_INCOMPLETE; keeping other bot features online');
  if (!memberCountChannel) console.warn('Hangout voice channel could not be resolved.');
  else {
    await configureHangoutChannel();
    await updateVoiceMemberCount(true);
  }
  creatorRole = await resolveCreatorRole();
  if (!creatorRole) console.warn('NEW CREATOR role not resolved. Using screening + no-role fallback quality checks.');
  else console.log(`Quality role: ${creatorRole.name} (${creatorRole.id})`);

  await syncInviteCounters({ bootstrap: true });
  await updateLeaderboard(true);
  await qualitySweep();

  refreshTimer = setInterval(() => syncInviteCounters().catch(console.error), cfg.pollMs);
  refreshTimer.unref();
  qualityTimer = setInterval(() => qualitySweep().catch(console.error), cfg.qualitySweepMs);
  qualityTimer.unref();
  memberCountTimer = setInterval(() => updateVoiceMemberCount(false).catch(console.error), 300000);
  memberCountTimer.unref();
  console.log(`READY ${client.user.tag} · ${guild.name} · live sync ${cfg.pollMs/1000}s · quality sweep ${cfg.qualitySweepMs/60000}m · live voice member count enabled`);
  console.log('FIRST_MESSAGE_GOLD_READY ' + JSON.stringify({ goldEditable: guild.roles.cache.get(GOLD_CREATOR_ID)?.editable === true, messageIntent: client.options.intents.has(GatewayIntentBits.GuildMessages) }));
  setTimeout(async () => {
    await retireSilverCreatorRole();
    await sweepCreatorRanksOnce().catch(console.error);
  }, 5000).unref?.();
  // Idempotent migration: retry outstanding Silver members after a restart or transient error.
  const silverRetry = setInterval(() => {
    if (!guild?.roles.cache.has(SILVER_CREATOR_ID)) { clearInterval(silverRetry); return; }
    void retireSilverCreatorRole();
  }, 60000);
  silverRetry.unref?.();
});

client.on('messageCreate', async (message) => {
  if (!guild || message.guildId !== guildId || message.author?.bot || message.webhookId || message.system) return;
  if (message.type !== 0 && message.type !== 19) return;
  try {
    const member = message.member || await guild.members.fetch(message.author.id);
    if (await awardGold(member, NEW_CREATOR_ID, 'First server message: promote to Gold Creator')) {
      console.log('FIRST_MESSAGE_GOLD_AWARDED');
    }
  } catch (err) {
    console.error('FIRST_MESSAGE_GOLD_FAILED ' + String(err?.message || err));
  }
});

client.on('guildMemberAdd', (member) => {
  if (member.guild.id !== guildId) return;
  queueVoiceMemberCountUpdate();
  joinQueue = joinQueue.then(() => processJoin(member)).catch(console.error);
});

client.on('guildMemberRemove', (member) => {
  if (member.guild.id !== guildId) return;
  queueVoiceMemberCountUpdate();
  revokeReferral(member.id, 'left server').catch(console.error);
});


client.on('guildMemberUpdate', (oldMember, newMember) => {
  if (newMember.guild.id !== guildId) return;
  const before = memberCreatorRankIds(oldMember).join(',');
  const after = memberCreatorRankIds(newMember).join(',');
  if (before === after || memberCreatorRankIds(newMember).length <= 1) return;
  normalizeCreatorRanks(newMember).catch((err) => console.error('CREATOR_RANK_NORMALIZE_FAILED', newMember.id, err));
});

client.on('interactionCreate', async (i) => {
  if (!i.isButton() || i.guildId !== guildId || !i.customId.startsWith('ref:')) return;
  if (!(await acquireLock(`interaction:${i.id}`, 60))) return;
  await loadSharedState();
  try {
    if (cfg.roleId) {
      const member = await guild.members.fetch(i.user.id).catch(() => null);
      const eligibleRoleIds = new Set([
        ...CREATOR_RANK_IDS,
        '1539578951364775956',
        '1427337798129680523',
        '1447969609176318042',
        '1534133542647500861'
      ]);
      const eligible = member && member.roles.cache.some((role) => eligibleRoleIds.has(role.id));
      if (!eligible) {
        await i.reply({ content: 'This invite programme is available to Academy creators.', flags: MessageFlags.Ephemeral });
        return;
      }
    }
    if (i.customId === 'ref:get') {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const url = await getOrCreateLink(i.user);
      const n = weekCount(i.user.id);
      await i.editReply(`🔗 **Your personal Academy invite**\n${url}\n\n**This week:** ${n} invite${n === 1 ? '' : 's'}`);
      return;
    }
    if (i.customId === 'ref:stats') {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      await syncInviteCounters();
      const n = weekCount(i.user.id);
      const revoked = revokedCount(i.user.id);
      await i.editReply(`📊 **Your stats**\nThis week: **${n} invite${n === 1 ? '' : 's'}**\nAuto-revoked this week: **${revoked}**\nResets Monday at 00:00 UK.`);
      return;
    }
    if (i.customId === 'ref:rewards') {
      await i.reply({ content: '🎁 **Rewards coming soon.**\nInvites count immediately, with low-quality referrals automatically removable.', flags: MessageFlags.Ephemeral });
    }
  } catch (err) {
    console.error(err);
    const msg = 'Something went wrong. Staff can check the bot logs.';
    if (i.deferred || i.replied) await i.editReply(msg).catch(() => {}); else await i.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

http.createServer((req, res) => {
  const requestUrl = new URL(req.url || '/', 'http://localhost');

  if (requestUrl.pathname === '/course') {
    if (req.method === 'GET') recordCourseClick();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    res.writeHead(302, {
      location: COURSE_DESTINATION,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex'
    });
    res.end();
    return;
  }

  if (requestUrl.pathname === '/healthz') {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const baselineAt = Date.parse(state.courseClickBaselineAt || '');
    const baselineClicks = Number.isFinite(baselineAt) && baselineAt >= cutoff
      ? Number(state.courseClickBaselineClicks || 0)
      : 0;
    const recentClicks = (state.courseClickTimes || []).filter((x) => Date.parse(x) >= cutoff).length;

    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      discord: client.isReady(),
      role: creatorRole?.id || null,
      memberCount: Number(guild?.memberCount || 0),
      courseClicks: Number(state.courseClicks || 0),
      courseClicksLast7Days: baselineClicks + recentClicks,
      lastCourseClickAt: state.lastCourseClickAt || null,
      sharedState: redis ? 'redis' : 'local'
    }));
    return;
  }

  res.writeHead(404); res.end('not found');
}).listen(cfg.port, '0.0.0.0', () => console.log(`health :${cfg.port}/healthz`));

process.on('SIGTERM', () => { save(); client.destroy(); process.exit(0); });
process.on('SIGINT', () => { save(); client.destroy(); process.exit(0); });
client.login(token);
