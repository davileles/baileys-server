// ── RODIZIO DOS LINKS DE CONVITE DO TICA PROMOS (29/12/2026) ─────────────────
// Um link de convite que vaza vale para sempre. Todo dia o server.js redefine o
// de UM grupo, em rodizio, e redefine na hora o do grupo que receber entrada em
// massa (entrada-massa.js). Aqui so a logica pura: plano do dia, ordem, limites
// e leitura do erro. O estado NUNCA guarda convite.
//
//   CONVITE_RODIZIO=0          desliga a troca diaria
//   CONVITE_RODIZIO_POR_DIA=1  trocas por dia (1 a 3)
//   CONVITE_TROCA_MASSA=0      desliga a troca na entrada em massa

const DIA_MS = 86400000;
export const JANELA_INI_MIN = 5 * 60;          // 05:00
export const JANELA_FIM_MIN = 6 * 60 + 30;     // 06:30: ate aqui vai o sorteio
export const LIMITE_MIN     = 8 * 60;          // 08:00: depois disso, so amanha
export const GRUPOS_POR_TROCA = 3;             // grupos tentados ate um dar certo
export const REPETE_MS = 60 * 60000;           // nunca o mesmo grupo duas vezes em 60 min
export const URGENTES_POR_CONTA = 3;
export const URGENTES_POR_DIA = 8;
const DIAS_SEM_TROCA = 3;
const TROCAS_GUARDADAS = 60;

// O dono redefiniu a mao, em 29/12/2026, os grupos de numero #01 a #11.
export const SEMENTE_EM = '2026-12-29T19:30:00.000Z';
const RE_SEMENTE = /#(0[1-9]|1[01])\s*$/;

export function configRodizio(env = process.env) {
  const n = Math.floor(Number(String(env.CONVITE_RODIZIO_POR_DIA ?? '').trim() || 1));
  return {
    diario: String(env.CONVITE_RODIZIO ?? '1').trim() !== '0',
    urgente: String(env.CONVITE_TROCA_MASSA ?? '1').trim() !== '0',
    porDia: Number.isFinite(n) ? Math.min(3, Math.max(1, n)) : 1,
  };
}

// Data e minuto do dia em Sao Paulo (-03:00 fixo).
export function agoraSP(ms) {
  const d = new Date(ms - 3 * 3600000);
  return { data: d.toISOString().slice(0, 10), minuto: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export function novoEstado(ms) {
  return { criadoEm: new Date(ms).toISOString(), atualizadoEm: null, semeado: false, pausado: false, motivo: null,
    contarDesde: null, alertaSemTroca: null, plano: null, urgentes: null, ultimas: {}, falhas: {}, trocas: [] };
}
const objeto = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
export function normalizarEstado(bruto, ms) {
  const e = { ...novoEstado(ms), ...objeto(bruto) };
  e.ultimas = objeto(e.ultimas); e.falhas = objeto(e.falhas);
  if (!Array.isArray(e.trocas)) e.trocas = [];
  if (!e.plano || !Array.isArray(e.plano.itens)) e.plano = null;
  return e;
}
// O download do GitHub no boot pode trazer uma copia mais velha que a do disco
// (o envio leva ate 3 min); vale a gravada por ultimo.
export function maisRecente(a, b) {
  if (!a || !b) return a || b || null;
  return (Date.parse(a.atualizadoEm) || 0) >= (Date.parse(b.atualizadoEm) || 0) ? a : b;
}

// grupos = [{ jid, nome }]. So conclui quando todos tem nome (ou apos 24 h).
export function semear(e, grupos, ms) {
  if (e.semeado || !grupos.length) return 0;
  let q = 0;
  for (const g of grupos) {
    if (!g.nome || e.ultimas[g.jid] || !RE_SEMENTE.test(g.nome)) continue;
    e.ultimas[g.jid] = { em: SEMENTE_EM, origem: 'semente', nome: g.nome };
    q++;
  }
  if (grupos.every(g => g.nome) || ms - Date.parse(e.criadoEm) > DIA_MS) e.semeado = true;
  return q;
}

// Quem foi trocado ha mais tempo primeiro. Grupo que falhou conta como se
// tivesse sido trocado na hora da falha: vai para o fim da fila.
export function ordenar(e, grupos) {
  const vez = (jid) => Math.max(Date.parse(e.ultimas[jid]?.em) || 0, Date.parse(e.falhas[jid]) || 0);
  return [...grupos].sort((a, b) => (vez(a.jid) - vez(b.jid)) || String(a.nome || a.jid).localeCompare(String(b.nome || b.jid), 'pt-BR'));
}

// Um horario por troca, cada um na sua fatia da janela. true = plano novo.
export function garantirPlano(e, ms, porDia = 1, sorteio = Math.random) {
  const { data } = agoraSP(ms);
  if (e.plano?.data === data) return false;
  const fatia = (JANELA_FIM_MIN - JANELA_INI_MIN) / porDia;
  e.plano = { data, itens: Array.from({ length: porDia }, (_, i) => ({
    minuto: Math.floor(JANELA_INI_MIN + fatia * i + sorteio() * fatia), estado: 'pendente' })) };
  return true;
}
export function itemDevido(e, ms) {
  const { data, minuto } = agoraSP(ms);
  if (e.plano?.data !== data || minuto >= LIMITE_MIN) return null;
  return e.plano.itens.find(i => i.estado === 'pendente' && minuto >= i.minuto) || null;
}

// Faz a troca do dia. `trocar(grupo)` devolve { ok, falhou, parar }: falhou =
// vai para o fim da fila; parar = nao tenta outro grupo hoje. O item e gravado
// como 'iniciado' ANTES da acao: um redeploy no meio nao causa segunda troca.
export async function rodarItem({ estado, item, grupos, trocar, salvar, agora = Date.now }) {
  item.estado = 'iniciado';
  item.em = new Date(agora()).toISOString();
  if (!salvar()) { item.estado = 'pendente'; return { ok: false, tentados: 0, motivo: 'nao consegui gravar o estado' }; }
  let tentados = 0, ultimo = null;
  for (const g of ordenar(estado, grupos).slice(0, GRUPOS_POR_TROCA)) {
    tentados++;
    ultimo = await trocar(g);
    if (ultimo.ok) break;
    if (ultimo.falhou) { estado.falhas[g.jid] = new Date(agora()).toISOString(); salvar(); }
    if (ultimo.parar) break;
  }
  item.estado = ultimo?.ok ? 'ok' : 'falhou';
  salvar();
  return { ok: !!ultimo?.ok, tentados, motivo: ultimo?.motivo || null };
}

export function registrarTroca(e, { jid, nome, conta, motivo, urgente }, ms) {
  const em = new Date(ms).toISOString();
  e.ultimas[jid] = { em, origem: urgente ? 'urgente' : 'diario', nome, conta };
  delete e.falhas[jid];
  e.trocas = [{ em, jid, nome, conta, motivo, urgente: !!urgente }, ...e.trocas].slice(0, TROCAS_GUARDADAS);
}
// Minutos desde a ultima troca feita pelo servidor, se ainda dentro da trava.
export function trocadoHaPouco(e, jid, ms) {
  const u = e.ultimas[jid];
  if (!u || u.origem === 'semente') return null;
  const passou = ms - Date.parse(u.em);
  return passou >= 0 && passou < REPETE_MS ? Math.floor(passou / 60000) : null;
}

export function urgentesDeHoje(e, ms) {
  const { data } = agoraSP(ms);
  if (e.urgentes?.data !== data) e.urgentes = { data, total: 0, porConta: {} };
  return e.urgentes;
}
export function contarUrgente(e, conta, ms) {
  const u = urgentesDeHoje(e, ms);
  u.total++;
  u.porConta[conta] = (u.porConta[conta] || 0) + 1;
}

// Dias seguidos sem nenhuma troca do servidor; so avalia depois das 08:00 e
// repete o aviso a cada 3 dias. Devolve o numero de dias, ou null.
export function diasParado(e, ms) {
  const { data, minuto } = agoraSP(ms);
  if (e.pausado || minuto < LIMITE_MIN) return null;
  const marcos = [e.criadoEm, e.contarDesde, e.trocas[0]?.em].map(v => Date.parse(v) || 0);
  const dia = (d) => Date.parse(d + 'T00:00:00Z') / DIA_MS;
  const dias = dia(data) - dia(agoraSP(Math.max(...marcos)).data);
  if (dias < DIAS_SEM_TROCA) return null;
  if (e.alertaSemTroca && dia(data) - dia(e.alertaSemTroca) < DIAS_SEM_TROCA) return null;
  return dias;
}

// 'permissao' = o WhatsApp recusou, da para tentar outra conta; 'limite' = parar
// por hoje; 'recusado' = nao trocou; 'incerto' = pode ter trocado (timeout, queda).
export function classificarErro(erro) {
  const m = String(erro?.message || erro || '');
  const cod = Number(erro?.data);
  if (cod === 429 || /rate-overlimit/i.test(m)) return 'limite';
  if (cod === 401 || cod === 403 || /forbidden|not-authorized/i.test(m)) return 'permissao';
  if ((cod >= 400 && cod < 500 && cod !== 408) || /item-not-found|not-acceptable|bad-request|\blocked\b|suspended/i.test(m)) return 'recusado';
  return 'incerto';
}
