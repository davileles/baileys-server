// ── ENTRADA EM MASSA NOS GRUPOS DO TICA PROMOS (29/12/2026) ──────────────────
// Relato de outros donos de grupo: alguem poe varios numeros de uma vez no
// grupo, todos denunciam e o WhatsApp suspende o grupo. Este modulo e so a
// logica pura (contagem, julgamento e texto); quem le os cliques, pede a pausa
// no rodizio e manda o alerta e o server.js (vigiarEntradaMassa).
// Ninguem e removido por aqui.
//
//   ENTRADA_MASSA=0            desliga (padrao ligado)
//   ENTRADA_MASSA_N=10         pessoas distintas que disparam a avaliacao
//   ENTRADA_MASSA_MIN=5        janela, em minutos
//   ENTRADA_MASSA_PAUSA_MIN=60 minutos fora do rodizio (0 = nunca tira)

function inteiro(v, padrao, minimo) {
  const s = String(v ?? '').trim();
  const n = s === '' ? NaN : Math.floor(Number(s));
  return Number.isFinite(n) ? Math.max(minimo, n) : padrao;
}

export function configEntradaMassa(env = process.env) {
  return {
    ligado: String(env.ENTRADA_MASSA ?? '1').trim() !== '0',
    n: inteiro(env.ENTRADA_MASSA_N, 10, 3),
    janelaMs: inteiro(env.ENTRADA_MASSA_MIN, 5, 1) * 60000,
    pausaMin: inteiro(env.ENTRADA_MASSA_PAUSA_MIN, 60, 0),
  };
}

// Guarda alem da janela para a avaliacao (20 s depois) ainda ver a rajada toda.
const FOLGA_MS = 10 * 60000;
const MAX_POR_GRUPO = 2000;

export function criarDetector({ n = 10, janelaMs = 5 * 60000 } = {}) {
  const grupos = new Map();   // jid -> [{ em, ids:[digitos], tel }] em ordem de chegada

  function podar(jid, agoraMs) {
    const lista = grupos.get(jid);
    if (!lista) return [];
    const viva = lista.filter(e => agoraMs - e.em <= janelaMs + FOLGA_MS).slice(-MAX_POR_GRUPO);
    if (viva.length) grupos.set(jid, viva); else grupos.delete(jid);
    return viva;
  }
  // inicioMs: comeco da rajada; sem ele, a janela que termina agora.
  function noPeriodo(jid, agoraMs, inicioMs) {
    const ini = Number.isFinite(inicioMs) ? inicioMs : agoraMs - janelaMs;
    return podar(jid, agoraMs).filter(e => e.em >= ini && e.em <= agoraMs);
  }

  return {
    // ids = identificadores da MESMA pessoa (LID e/ou telefone, so digitos).
    // true = o grupo tem n+ pessoas distintas na janela.
    registrar(jid, ids, agoraMs, telefone = null) {
      const meus = [].concat(ids || []).filter(Boolean).map(String);
      if (!jid || !meus.length) return false;
      const lista = podar(jid, agoraMs);
      const i = lista.findIndex(e => e.ids.some(x => meus.includes(x)));
      if (i < 0 || agoraMs - lista[i].em > janelaMs) {
        if (i >= 0) lista.splice(i, 1);
        lista.push({ em: agoraMs, ids: meus, tel: telefone ? String(telefone) : null });
        grupos.set(jid, lista);
      }
      return noPeriodo(jid, agoraMs).length >= n;
    },
    resumo(jid, agoraMs, inicioMs) {
      const l = noPeriodo(jid, agoraMs, inicioMs);
      return {
        total: l.length,
        inicioMs: l.length ? l[0].em : null,
        fimMs: l.length ? l[l.length - 1].em : null,
        telefones: l.map(e => e.tel).filter(Boolean),
      };
    },
    gruposComMovimento(minimo, agoraMs, inicioMs) {
      let q = 0;
      for (const jid of [...grupos.keys()]) if (noPeriodo(jid, agoraMs, inicioMs).length >= minimo) q++;
      return q;
    },
    // Entradas guardadas na memoria (para teste e diagnostico).
    guardadas() { let q = 0; for (const l of grupos.values()) q += l.length; return q; },
  };
}

// cliques: null = nao deu para ler. trocar = redefinir o link de convite: so com
// os cliques lidos e sem reconexao recente.
export function julgar({ total, cliques = null, gruposJuntos = 0, reconexaoRecente = false }) {
  const juntos = gruposJuntos >= 3;
  if (juntos && reconexaoRecente)
    return { alarme: false, pausar: false, trocar: false, motivo: 'o servidor recebeu de uma vez o que acumulou enquanto estava fora' };
  if (cliques !== null && cliques >= total / 2)
    return { alarme: false, pausar: false, trocar: false, motivo: 'as pessoas vieram do nosso link' };
  if (juntos)
    return { alarme: true, pausar: false, trocar: cliques !== null, motivo: gruposJuntos + ' grupos receberam muita gente ao mesmo tempo' };
  if (reconexaoRecente)
    return { alarme: true, pausar: false, trocar: false, motivo: 'o servidor reconectou há pouco e pode ter recebido entradas acumuladas' };
  if (cliques === null)
    return { alarme: true, pausar: false, trocar: false, motivo: 'sem os cliques não dá para saber se vieram do nosso link' };
  return { alarme: true, pausar: true, trocar: true, motivo: 'poucos cliques no nosso link para tanta gente' };
}

const DDI_2 = new Set(('20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 '
  + '60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98').split(' '));

// { ddd:'31' } para celular/fixo do Brasil, { ddi:'57' } para o resto.
function origemDoTelefone(tel) {
  const t = String(tel || '');
  if (/^55\d{10,11}$/.test(t)) return { ddd: t.slice(2, 4) };
  if (/^[17]/.test(t)) return { ddi: t[0] };
  return { ddi: DDI_2.has(t.slice(0, 2)) ? t.slice(0, 2) : t.slice(0, 3) };
}
function contar(lista) {
  const m = new Map();
  for (const x of lista) m.set(x, (m.get(x) || 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
const pessoas = (q) => q + (q === 1 ? ' pessoa' : ' pessoas');

function horaSaoPaulo(v) {
  const d = new Date(v);
  if (isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

// pausa.tipo: 'pausado' (ate) | 'unico' | 'fora' | 'falhou' | 'desligada' | 'nao' (motivo)
function linhaDaPausa(pausa) {
  const p = pausa || {};
  if (p.tipo === 'pausado') {
    const h = horaSaoPaulo(p.ate);
    return 'Tirei o grupo do rodízio' + (h ? ' até ' + h : '') + ': o nosso link não manda ninguém novo para ele nesse período.';
  }
  if (p.tipo === 'unico') return 'Não tirei do rodízio: é o único grupo do link.';
  if (p.tipo === 'fora') return 'O grupo já está fora do rodízio do nosso link.';
  if (p.tipo === 'falhou') return 'Tentei tirar o grupo do rodízio e não consegui.';
  if (p.tipo === 'desligada') return 'Não tirei do rodízio: a pausa automática está desligada.';
  return 'Não tirei do rodízio' + (p.motivo ? ': ' + p.motivo : '') + '.';
}

// troca.tipo: 'trocado' | 'incerto' | 'recente' (min) | 'andamento' | 'falhou' (motivo) | 'desligada' | 'nao' (motivo)
function linhaDaTroca(troca) {
  const t = troca || {};
  if (t.tipo === 'trocado') return 'Redefini o link de convite: o antigo parou de funcionar.';
  if (t.tipo === 'incerto') return 'Mandei redefinir o link de convite, mas o WhatsApp não confirmou. Confira no grupo.';
  if (t.tipo === 'recente') return 'Não redefini o link de convite de novo: ele já foi trocado há ' + (t.min || 0) + ' min.';
  if (t.tipo === 'andamento') return 'A troca do link de convite ainda está em andamento. Se ela falhar, eu aviso.';
  if (t.tipo === 'falhou') return 'Tentei redefinir o link e não consegui: ' + (t.motivo || 'erro no WhatsApp') + '. Faça pelo WhatsApp agora.';
  if (t.tipo === 'desligada') return 'Não redefini o link de convite: a troca automática está desligada.';
  return 'Não redefini o link de convite' + (t.motivo ? ': ' + t.motivo : '') + '.';
}

// Nunca leva telefone: so contagem por DDD/DDI.
export function textoAlarme({ grupo, total, inicioMs, fimMs, cliques = null, telefones = [], pausa = null, troca = null }) {
  const min = Math.max(1, Math.ceil(((fimMs || 0) - (inicioMs || 0)) / 60000));
  const origens = (telefones || []).map(origemDoTelefone);
  const ddds = contar(origens.filter(o => o.ddd).map(o => o.ddd)).slice(0, 3);
  const ddis = contar(origens.filter(o => o.ddi).map(o => o.ddi)).slice(0, 5);

  const linhas = [
    '🚨 *Entrada em massa — ' + grupo + '*', '',
    'Entraram *' + pessoas(total) + '* em ' + min + (min === 1 ? ' minuto.' : ' minutos.'),
    cliques === null ? 'Não consegui ler os cliques do nosso link.'
      : cliques === 0 ? 'O nosso link não mandou nenhum clique para esse grupo no período.'
      : 'O nosso link mandou ' + cliques + (cliques === 1 ? ' clique' : ' cliques') + ' para esse grupo no período.',
  ];
  if (ddds.length) linhas.push('DDDs mais comuns: ' + ddds.map(([d, q]) => d + ' (' + q + ')').join(', ') + '.');
  if (ddis.length) linhas.push('De fora do Brasil: ' + ddis.map(([d, q]) => '+' + d + ' (' + q + ')').join(', ') + '.');
  // Na falha, o pedido de redefinir ja esta na linha da troca.
  const pedirLink = !['trocado', 'incerto', 'recente', 'andamento', 'falhou'].includes(troca?.tipo);
  linhas.push('', linhaDaTroca(troca), linhaDaPausa(pausa), '',
    'Se não reconhecer o movimento, ligue *Aprovar novos participantes* no grupo' + (pedirLink ? ' e redefina o link de convite.' : '.'));
  return linhas.join('\n');
}
