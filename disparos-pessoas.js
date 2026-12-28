// disparos-pessoas.js — registro de tudo que o servidor manda no PRIVADO de uma
// pessoa (28/11/2026, pedido do Davi: "seria interessante ter um log do que foi
// disparado para as pessoas"). Motivo: a boas-vindas do CDV saía sem deixar
// rastro, e não havia como responder "esse número recebeu a mensagem?".
//
// Cada envio vira uma linha {em, tipo, telefone, jid, nome, conta, ok, erro,
// texto (até 1500 caracteres)}; desde 01/12/2026 a resposta da pessoa numa
// conversa do CDV também entra, com dir:'recebida'. Tipos usados hoje: boas-vindas, inclusao-cdv,
// balcao, renovacao-cdv, alerta-preco. Grupo NUNCA entra aqui (só privado).
//
// Guardado em shards mensais sessao/disparos_pessoas_AAAA-MM.json (mês em SP),
// cópia no repo privado de dados (dados/tsp/) pelo sync-github. O volume é a
// fonte da verdade; num volume novo o shard do mês é baixado do GitHub antes da
// primeira gravação, para não sobrescrever o histórico.
//
// Nunca derruba um envio: qualquer erro aqui só vai para o log.

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';

// 1500 desde 01/12/2026: a aba Mensagens do gestor mostra a conversa inteira
// (antes 400 cortava a mensagem dos grupos no meio).
const TEXTO_MAX = 1500;
const LINHAS_MAX_MES = 60000;        // teto de segurança por shard
const GRAVAR_APOS_MS = 5000;         // junta rajadas numa gravação só

let _d = { sessaoDir: './sessao', agendarPush: null, baixarArquivo: null };
const _shards = new Map();           // 'AAAA-MM' -> array de linhas
const _restaurados = new Map();      // 'AAAA-MM' -> Promise (restauração do GitHub)
const _sujos = new Set();
let _timer = null;

export function iniciarDisparosPessoas(deps) {
  _d = { ..._d, ...(deps || {}) };
  for (const ym of [mesSP(Date.now()), mesAnterior(mesSP(Date.now()))]) garantirShard(ym).catch(() => {});
}

function mesSP(ms) { return new Date(ms - 3 * 3600e3).toISOString().slice(0, 7); }
function mesAnterior(ym) {
  const [a, m] = ym.split('-').map(Number);
  return m === 1 ? (a - 1) + '-12' : a + '-' + String(m - 1).padStart(2, '0');
}
function nomeShard(ym) { return 'disparos_pessoas_' + ym + '.json'; }
function caminho(ym) { return _d.sessaoDir + '/' + nomeShard(ym); }

function lerDisco(ym) {
  try {
    if (!existsSync(caminho(ym))) return null;
    const j = JSON.parse(readFileSync(caminho(ym), 'utf-8'));
    return Array.isArray(j.disparos) ? j.disparos : [];
  } catch (e) { console.warn('[DISPAROS] Shard ' + ym + ' ilegível: ' + e.message); return null; }
}

// Carrega o shard do disco; se não existir, tenta o GitHub uma vez.
async function garantirShard(ym) {
  if (_shards.has(ym)) return _shards.get(ym);
  if (!_restaurados.has(ym)) {
    _restaurados.set(ym, (async () => {
      let linhas = lerDisco(ym);
      if (linhas === null && typeof _d.baixarArquivo === 'function') {
        try { await _d.baixarArquivo(nomeShard(ym)); } catch (e) {}
        linhas = lerDisco(ym);
      }
      const atuais = _shards.get(ym) || [];   // linhas gravadas enquanto restaurava
      _shards.set(ym, [...(linhas || []), ...atuais]);
      if (atuais.length) marcarSujo(ym);
      return _shards.get(ym);
    })());
  }
  return _restaurados.get(ym);
}

function marcarSujo(ym) {
  _sujos.add(ym);
  if (_timer) return;
  _timer = setTimeout(() => { _timer = null; gravarSujos(); }, GRAVAR_APOS_MS);
}

function gravarSujos() {
  for (const ym of [..._sujos]) {
    _sujos.delete(ym);
    const linhas = _shards.get(ym) || [];
    try {
      if (!existsSync(_d.sessaoDir)) mkdirSync(_d.sessaoDir, { recursive: true });
      const tmp = caminho(ym) + '.tmp';
      writeFileSync(tmp, JSON.stringify({ mes: ym, atualizadoEm: new Date().toISOString(), disparos: linhas }));
      renameSync(tmp, caminho(ym));
      if (typeof _d.agendarPush === 'function') _d.agendarPush(nomeShard(ym));
    } catch (e) { console.warn('[DISPAROS] Falha ao gravar ' + ym + ': ' + e.message); }
  }
}

/** Grava tudo que estiver pendente (chamar no SIGTERM). */
export function flushDisparosPessoas() {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  gravarSujos();
}

function soDigitos(v) { return String(v || '').replace(/\D/g, ''); }
function telefoneDe(telefone, jid) {
  let t = soDigitos(telefone);
  if (!t && /@s\.whatsapp\.net$/.test(String(jid || ''))) t = soDigitos(String(jid).split('@')[0].split(':')[0]);
  if (t.length === 10 || t.length === 11) t = '55' + t;
  return t || null;
}
function textoCurto(t) {
  if (t && typeof t === 'object') t = t.legenda ? '[imagem] ' + t.legenda : '[mídia]';
  const s = String(t || '');
  return s.length > TEXTO_MAX ? s.slice(0, TEXTO_MAX) + '…' : s;
}

/**
 * Registra um envio no privado. {tipo, telefone?, jid?, nome?, conta?, texto?, ok, erro?}
 */
export function registrarDisparo(r) {
  try {
    if (!r || String(r.jid || '').endsWith('@g.us')) return;
    const ym = mesSP(Date.now());
    if (!_shards.has(ym)) { _shards.set(ym, []); garantirShard(ym).catch(() => {}); }
    const linhas = _shards.get(ym);
    linhas.push({
      em: new Date().toISOString(),
      tipo: String(r.tipo || 'outro'),
      telefone: telefoneDe(r.telefone, r.jid),
      jid: r.jid ? String(r.jid) : null,
      nome: r.nome ? String(r.nome).slice(0, 80) : null,
      conta: r.conta ? String(r.conta) : null,
      // 'recebida' = mensagem que a pessoa mandou (só conversas do CDV, desde
      // 01/12/2026); sem o campo = enviada pelo servidor.
      ...(r.dir === 'recebida' ? { dir: 'recebida' } : {}),
      ok: r.ok !== false,
      erro: r.ok === false ? String(r.erro || 'falhou').slice(0, 200) : null,
      texto: textoCurto(r.texto),
    });
    if (linhas.length > LINHAS_MAX_MES) linhas.splice(0, linhas.length - LINHAS_MAX_MES);
    marcarSujo(ym);
  } catch (e) { console.warn('[DISPAROS] Não registrou: ' + e.message); }
}

/**
 * Envolve um envio: registra ok/erro e devolve (ou relança) o resultado.
 */
export async function comRegistroDeDisparo(meta, fn) {
  try {
    const r = await fn();
    registrarDisparo({ ...meta, ok: true });
    return r;
  } catch (e) {
    registrarDisparo({ ...meta, ok: false, erro: e && e.message });
    throw e;
  }
}

/**
 * Consulta. {telefone?, tipo?, dias? (padrão 30, até 90), limite? (padrão 300, até 2000), ok?}
 * Telefone casa pelos 8 últimos dígitos (pega com e sem o 9).
 */
export async function listarDisparos(q = {}) {
  const dias = Math.max(1, Math.min(90, Number(q.dias) || 30));
  const limite = Math.max(1, Math.min(2000, Number(q.limite) || 300));
  const desde = Date.now() - dias * 864e5;
  const meses = new Set();
  for (let t = desde; t <= Date.now() + 864e5; t += 864e5) meses.add(mesSP(t));
  meses.add(mesSP(Date.now()));
  const d8 = soDigitos(q.telefone).slice(-8);
  const tipos = q.tipo ? new Set(String(q.tipo).split(',').map(s => s.trim()).filter(Boolean)) : null;
  const okFiltro = q.ok === 'true' || q.ok === true ? true : q.ok === 'false' || q.ok === false ? false : null;
  let todas = [];
  for (const ym of meses) {
    const linhas = await garantirShard(ym).catch(() => []);
    for (const l of linhas || []) {
      if (Date.parse(l.em) < desde) continue;
      if (tipos && !tipos.has(l.tipo)) continue;
      if (okFiltro !== null && l.ok !== okFiltro) continue;
      if (d8) {
        const alvo = soDigitos(l.telefone) || soDigitos(String(l.jid || '').split('@')[0]);
        if (alvo.slice(-8) !== d8) continue;
      }
      todas.push(l);
    }
  }
  todas.sort((a, b) => (b.em < a.em ? -1 : b.em > a.em ? 1 : 0));
  const porTipo = {};
  let falhas = 0;
  for (const l of todas) { if (l.dir === 'recebida') continue; porTipo[l.tipo] = (porTipo[l.tipo] || 0) + 1; if (!l.ok) falhas++; }
  return { ok: true, dias, total: todas.length, falhas, porTipo, disparos: todas.slice(0, limite) };
}
