function parseFilters(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameQueue(a, b) {
  if (a.region !== b.region || a.cluster !== b.cluster || a.plugin_type !== b.plugin_type || a.game_type !== b.game_type) return false;
  const af = parseFilters(a.filter_json);
  const bf = parseFilters(b.filter_json);
  return (af.lobbyName || 'matchmaking') === (bf.lobbyName || 'matchmaking')
    && (af.pluginName || null) === (bf.pluginName || null)
    && stable(af.roomProperties || {}) === stable(bf.roomProperties || {});
}

/** Selects a group only when every ticket's min/max player constraints are met. */
export function selectCompatibleTickets(currentTicket, candidates, requestedMaxPlayers) {
  const currentFilters = parseFilters(currentTicket.filter_json);
  const limit = Math.max(2, Math.min(100, Number(requestedMaxPlayers) || 4));
  const group = [currentTicket];
  for (const candidate of candidates) {
    if (group.length >= limit) break;
    if (candidate.id === currentTicket.id || !sameQueue(currentTicket, candidate)) continue;
    const filters = parseFilters(candidate.filter_json);
    const nextSize = group.length + 1;
    if (Number(filters.maxPlayers || 4) < nextSize) continue;
    if (group.some(ticket => Number(parseFilters(ticket.filter_json).maxPlayers || 4) < nextSize)) continue;
    group.push(candidate);
  }
  if (group.length < Number(currentFilters.minPlayers || 2)) return [];
  if (!group.every(ticket => {
    const f = parseFilters(ticket.filter_json);
    return Number(f.minPlayers || 2) <= group.length && Number(f.maxPlayers || 4) >= group.length;
  })) return [];
  return group;
}
