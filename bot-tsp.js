// ── BOT DO TELEGRAM (criacao manual de cupom / oferta / mensagem) ────────────
// Interface conversacional com botoes para o operador cadastrar conteudo do
// celular, sem abrir o painel. NAO reimplementa regra de negocio: monta o
// objeto de dados e entrega para as MESMAS funcoes que o monitoramento usa
// (formatarCupomTSP, enfileirarCupomTSP, enviarCupomParaGrupos). Se o template
// do cupom mudar no painel, a mensagem do bot muda junto.
//
// Sem dependencia nova: fala com a Bot API por fetch puro.
//
// Faxina da virada do dia: telegram-faxina.js, a mesma dos bots de revisao.
// Aqui ela e ligada a mao porque este bot tem transporte proprio.
//
// Env:
//   TELEGRAM_BOT_TOKEN   token do @BotFather (obrigatorio; ausente = bot off)
//   TELEGRAM_BOT_ADMINS  ids numericos autorizados, separados por virgula
//   TELEGRAM_BOT_SECRET  segredo do path do webhook (default: 'tsp')
//   BOT_TSP_URL          URL publica do servico (default: RAILWAY_PUBLIC_DOMAIN)

const TOKEN  = process.env.TELEGRAM_BOT_TOKEN || '';
const SECRET = process.env.TELEGRAM_BOT_SECRET || 'tsp';
const ADMINS = new Set(
  String(process.env.TELEGRAM_BOT_ADMINS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
);

export const BOT_TSP_ATIVO = !!TOKEN;
export const BOT_TSP_PATH  = `/bot-tsp/webhook/${SECRET}`;

import { criarFaxina } from './telegram-faxina.js';
const faxina = criarFaxina({ nome: 'BOT-TSP', tg: (m, b) => tg(m, b) });
export const estadoFaxinaTsp = () => faxina.estado();

// Injetado pelo server.js no boot. Manter o bot ignorante das entranhas do
// servidor evita import circular e deixa claro qual e a superficie usada.
let dep = null;

// ── SESSOES DO ASSISTENTE ────────────────────────────────────────────────────
// Estado de wizard vive em memoria: dura minutos e se perde num redeploy do
// Railway (aceitavel — o operador so refaz o passo). Nada de valor persiste
// aqui: o cupom so vira dado depois de confirmado.
const sessoes = new Map();           // chatId → { fluxo, passo, dados, msgId, expiraEm }
const SESSAO_TTL_MS = 30 * 60 * 1000;

setInterval(() => {
  const agora = Date.now();
  for (const [k, s] of sessoes) if (s.expiraEm < agora) sessoes.delete(k);
}, 5 * 60 * 1000).unref?.();

function abrir(chatId, fluxo) {
  const s = { fluxo, passo: null, dados: {}, msgId: null, expiraEm: Date.now() + SESSAO_TTL_MS };
  sessoes.set(String(chatId), s);
  return s;
}
function sessao(chatId) {
  const s = sessoes.get(String(chatId));
  if (!s) return null;
  s.expiraEm = Date.now() + SESSAO_TTL_MS;
  return s;
}

// ── BOT API ──────────────────────────────────────────────────────────────────
async function tg(metodo, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${metodo}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  faxina.anotarResultado(d);
  if (!d.ok) console.warn(`[BOT-TSP] ${metodo} falhou:`, d.description || r.status);
  return d;
}

// Canal de alerta operacional independente do WhatsApp: manda `texto` (plain
// text, sem parse_mode — Markdown malformado faria o Telegram recusar o aviso)
// para todos os TELEGRAM_BOT_ADMINS. Usado pelo watchdog do server.js: se o
// sock do WhatsApp morrer por inteiro, este e o unico canal que ainda chega.
export async function notificarAdminsTelegram(texto) {
  if (!TOKEN || !ADMINS.size) return false;
  let algum = false;
  for (const chatId of ADMINS) {
    try {
      const d = await tg('sendMessage', { chat_id: chatId, text: texto });
      if (d && d.ok) algum = true;
    } catch (e) { console.warn('[BOT-TSP] Alerta a admin ' + chatId + ' falhou:', e.message); }
  }
  return algum;
}

// Previa com foto para os admins. Legenda do sendPhoto aceita 1024 caracteres:
// passou disso, a foto vai sozinha e o texto segue logo abaixo. Foto que o
// Telegram nao consegue baixar nao derruba a previa — cai para texto puro.
export async function notificarAdminsTelegramFoto(imagemUrl, texto) {
  if (!TOKEN || !ADMINS.size) return false;
  let algum = false;
  for (const chatId of ADMINS) {
    try {
      let ok = false;
      if (imagemUrl) {
        const cabe = String(texto || '').length <= 1024;
        const d = await tg('sendPhoto', { chat_id: chatId, photo: imagemUrl, ...(cabe ? { caption: texto } : {}) });
        ok = !!(d && d.ok);
        if (ok && !cabe) ok = !!(await tg('sendMessage', { chat_id: chatId, text: texto, disable_web_page_preview: true }))?.ok;
      }
      if (!ok) ok = !!(await tg('sendMessage', { chat_id: chatId, text: texto, disable_web_page_preview: true }))?.ok;
      if (ok) algum = true;
    } catch (e) { console.warn('[BOT-TSP] Previa a admin ' + chatId + ' falhou:', e.message); }
  }
  return algum;
}

function teclado(linhas) {
  return { inline_keyboard: linhas.map(l => l.map(([texto, data]) => ({ text: texto, callback_data: data }))) };
}

// Uma unica funcao de saida: quando veio de um botao, EDITA a mensagem em vez
// de empilhar outra. O chat fica com um card so, que vai mudando de passo.
async function falar(chatId, texto, kb, editarMsgId) {
  const base = { chat_id: chatId, text: texto, parse_mode: 'Markdown' };
  if (kb) base.reply_markup = kb;
  if (editarMsgId) {
    const d = await tg('editMessageText', { ...base, message_id: editarMsgId });
    if (d.ok) return d.result;
  }
  const d = await tg('sendMessage', base);
  return d.result || null;
}

// ── PARSE ────────────────────────────────────────────────────────────────────
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^\d,.-]/g, '').replace(/\.(?=\d{3}\b)/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

// ── QUANDO ENVIAR / PRIORIDADE / DESTINO ─────────────────────────────────────
// 08/11/2026, regra do Davi: as opcoes de envio sao as MESMAS no site (abas
// Criar cupom, Criar oferta e Mensagem livre), na extensao e no bot:
//   🕐 Na janela (padrao) — segue a janela de disparos; dentro dela entra na
//      fila de publicacao, fora vira agendamento para a proxima abertura.
//   ⚡ Agora — sai na hora, sem esperar o espacamento.
//   📅 Agendar — data e hora escolhidas (horario de Brasilia).
//   ⚡ Prioridade maxima (so na janela) — passa na frente da fila.
//   🧭 Destino — 🤖 Automatico (o roteamento do servidor) ou trilhas escolhidas.
const QUANDO_ROT   = { janela: '🕐 Na janela', agora: '⚡ Agora', agendar: '📅 Agendar' };
const QUANDO_BOTAO = { janela: '🕐 Enviar na janela', agora: '⚡ Enviar agora', agendar: '📅 Agendar envio' };

function horaSP(iso) {
  try {
    return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit',
      hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  } catch (e) { return '?'; }
}

// "14:30" (hoje), "25/11 14:30" ou "25/11/2026 14:30" — sempre horario de
// Brasilia (-03:00 fixo). Devolve ISO ou null.
function lerDataHoraSP(t) {
  const s = String(t || '').trim().replace(/\s+(as|às|h)\s+/i, ' ');
  const hoje = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  let [ano, mes, dia] = hoje.split('-');
  let m = /^(\d{1,2})[:h](\d{2})$/.exec(s);
  let hh, mi;
  if (m) { hh = m[1]; mi = m[2]; }
  else {
    m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s+(\d{1,2})[:h](\d{2})$/.exec(s);
    if (!m) return null;
    dia = m[1]; mes = m[2]; if (m[3]) ano = m[3].length === 2 ? '20' + m[3] : m[3];
    hh = m[4]; mi = m[5];
  }
  const p2 = v => String(v).padStart(2, '0');
  if (Number(hh) > 23 || Number(mi) > 59 || Number(mes) > 12 || Number(dia) > 31) return null;
  const ms = Date.parse(ano + '-' + p2(mes) + '-' + p2(dia) + 'T' + p2(hh) + ':' + p2(mi) + ':00-03:00');
  return isNaN(ms) ? null : new Date(ms).toISOString();
}

function trilhasDisponiveis() {
  try { return (dep && dep.trilhasParaBot) ? dep.trilhasParaBot() : []; } catch (e) { return []; }
}

function resumoDestino(d) {
  if (!Array.isArray(d.trilhas)) return '🤖 Automático';
  if (!d.trilhas.length) return 'nenhuma trilha';
  const nomes = trilhasDisponiveis().filter(t => d.trilhas.includes(t.id)).map(t => t.nome || t.id);
  const txt = nomes.join(', ');
  return txt.length > 40 ? nomes.length + ' trilhas' : txt;
}

function linhasEnvio(d) {
  const q = d.quando || 'janela';
  const op = k => [(q === k ? '● ' : '') + QUANDO_ROT[k], 'e:q:' + k];
  const linhas = [[op('janela'), op('agora'), op('agendar')]];
  if (q === 'janela') linhas.push([[(d.prioridade ? '✅' : '⬜') + ' ⚡ Prioridade máxima', 'e:prio']]);
  linhas.push([['🧭 Destino: ' + resumoDestino(d), 'e:dest']]);
  const quando = q === 'agendar' ? (d.agendarEm ? ' · ' + horaSP(d.agendarEm) : ' · escolher hora') : '';
  linhas.push([[QUANDO_BOTAO[q] + quando, 'a:enviar']]);
  return linhas;
}

// Redesenha a tela final do fluxo aberto (cupom, oferta ou mensagem livre).
function telaFinal(chatId, s, editar, nota) {
  if (s.fluxo === 'cupom')  return previewCupom(chatId, s, editar);
  if (s.fluxo === 'oferta') return telaOferta(chatId, s, editar, nota);
  return telaLivre(chatId, s, nota, editar);
}

async function telaDestino(chatId, s, editar) {
  const d = s.dados;
  const lista = trilhasDisponiveis();
  const auto = !Array.isArray(d.trilhas);
  const linhas = [[[(auto ? '✅ ' : '') + '🤖 Automático', 'e:auto']]];
  lista.forEach((t, i) => {
    const on = !auto && d.trilhas.includes(t.id);
    linhas.push([[(on ? '✅ ' : '⬜ ') + (t.nome || t.id) + (t.categoria ? ' · nicho' : ' · geral'), 'e:tri:' + i]]);
  });
  linhas.push([['⬅️ Voltar', 'e:voltar']]);
  const explica = s.fluxo === 'cupom'
    ? 'Automático = grupos gerais + só-cupons + grupos de nicho onde o cupom serve.'
    : s.fluxo === 'oferta'
    ? 'Automático = grupos gerais + o nicho do produto, quando reconhecido.'
    : 'Automático = só os grupos gerais.';
  return falarPlano(chatId, '🧭 DESTINO\n\n' + explica + '\n\nOu marque as trilhas que devem receber.', teclado(linhas), editar);
}

// Botoes 'e:*' — opcoes de envio de qualquer fluxo aberto.
async function tratarBotaoEnvio(chatId, msgId, s, partes) {
  if (!s || !['cupom', 'oferta', 'msg'].includes(s.fluxo)) return falar(chatId, 'Essa sessão expirou.', MENU_KB(), msgId);
  const d = s.dados;
  const [, acao, arg] = partes;
  if (s.fluxo === 'msg') s.msgId = msgId;
  if (acao === 'q' && QUANDO_ROT[arg]) {
    d.quando = arg;
    if (arg === 'agendar') {
      s.passoAntes = s.passo;
      s.passo = 'agendar';
      return falarPlano(chatId, '📅 AGENDAR\n\nMande a data e a hora (horário de Brasília):\n• 14:30 → hoje\n• 25/11 14:30\n\n'
        + (d.agendarEm ? 'Hoje está: ' + horaSP(d.agendarEm) : ''),
        teclado([[['⬅️ Voltar', 'e:voltar']]]), msgId);
    }
  } else if (acao === 'prio') {
    d.prioridade = !d.prioridade;
  } else if (acao === 'dest') {
    return telaDestino(chatId, s, msgId);
  } else if (acao === 'auto') {
    d.trilhas = null;
    return telaDestino(chatId, s, msgId);
  } else if (acao === 'tri') {
    const t = trilhasDisponiveis()[Number(arg)];
    if (t) {
      const atual = Array.isArray(d.trilhas) ? d.trilhas.slice() : [];
      const k = atual.indexOf(t.id);
      if (k >= 0) atual.splice(k, 1); else atual.push(t.id);
      d.trilhas = atual;
    }
    return telaDestino(chatId, s, msgId);
  } else if (acao === 'voltar') {
    if (s.passo === 'agendar') {
      s.passo = s.passoAntes || null;
      if (!d.agendarEm) d.quando = 'janela';
    }
  }
  return telaFinal(chatId, s, msgId);
}

// ── FLUXO CUPOM ──────────────────────────────────────────────────────────────
const LOJAS = ['Amazon', 'Mercado Livre', 'Shopee', 'Magazine Luiza', 'Zé Delivery'];

const PASSOS_CUPOM = ['loja', 'codigo', 'tipo', 'valor', 'minimo', 'limite', 'maximo', 'restrito', 'gatilho', 'preview'];

function proximoPassoCupom(s) {
  const i = PASSOS_CUPOM.indexOf(s.passo);
  for (let j = i + 1; j < PASSOS_CUPOM.length; j++) {
    // Teto de desconto so existe em cupom percentual.
    if (PASSOS_CUPOM[j] === 'limite' && s.dados.tipo !== 'pct') continue;
    return PASSOS_CUPOM[j];
  }
  return 'preview';
}

async function pedirPassoCupom(chatId, s, editar) {
  const d = s.dados;
  switch (s.passo) {
    case 'loja':
      return falar(chatId, '*Novo cupom* 🏷️\n\nQual a loja?', teclado([
        ...LOJAS.map(l => [[l, 'c:loja:' + l]]),
        [['✏️ Outra loja', 'c:loja:__outra'], ['❌ Cancelar', 'a:cancelar']],
      ]), editar);

    case 'codigo':
      return falar(chatId, `Loja: *${d.loja}*\n\nDigite o *código do cupom*.`, teclado([
        [['Sem código', 'c:codigo:__vazio']],
        [['❌ Cancelar', 'a:cancelar']],
      ]), editar);

    case 'tipo':
      return falar(chatId, 'O desconto é em *percentual* ou em *reais*?', teclado([
        [['% Percentual', 'c:tipo:pct'], ['R$ Valor fixo', 'c:tipo:reais']],
        [['❌ Cancelar', 'a:cancelar']],
      ]), editar);

    case 'valor':
      return falar(chatId, d.tipo === 'pct'
        ? 'Digite o *percentual* de desconto (ex: `15`).'
        : 'Digite o *valor* do desconto em reais (ex: `30`).',
        teclado([[['❌ Cancelar', 'a:cancelar']]]), editar);

    case 'minimo':
      // "Sem minimo" e uma AFIRMACAO que vai para a mensagem. "Nao informado"
      // faz o template mandar conferir na loja. Sao coisas diferentes e o
      // operador precisa escolher qual das duas — nunca inferir.
      return falar(chatId, 'Tem *valor mínimo de compra*?', teclado([
        [['Sem mínimo', 'c:minimo:__zero'], ['Não informado', 'c:minimo:__desconhecido']],
        [['✏️ Digitar valor', 'c:minimo:__digitar']],
        [['❌ Cancelar', 'a:cancelar']],
      ]), editar);

    case 'limite':
      return falar(chatId, 'Tem *teto de desconto* (limite em R$ que o cupom abate)?', teclado([
        [['Sem teto', 'c:limite:__vazio'], ['✏️ Digitar', 'c:limite:__digitar']],
        [['❌ Cancelar', 'a:cancelar']],
      ]), editar);

    case 'maximo':
      return falar(chatId, 'Vale só para *produtos até* um certo preço?\n\n_Isso é o teto do PRODUTO, não do desconto._', teclado([
        [['Não tem', 'c:maximo:__vazio'], ['✏️ Digitar', 'c:maximo:__digitar']],
        [['❌ Cancelar', 'a:cancelar']],
      ]), editar);

    case 'restrito':
      // Cupom restrito nao pode entrar em oferta generica: o desconto anunciado
      // nao existiria no checkout do produto errado. O operador precisa dizer —
      // inferir pelo texto e exatamente o que da errado no radar.
      return falar(chatId, 'Esse cupom vale em *qualquer produto* da loja ou só numa *seleção específica*?', teclado([
        [['🛒 Qualquer produto', 'c:restrito:__nao']],
        [['🎯 Só produtos específicos', 'c:restrito:__sim']],
        [['❌ Cancelar', 'a:cancelar']],
      ]), editar);

    case 'gatilho':
      return falar(chatId, 'Quer um *gatilho* no topo da mensagem?', teclado([
        [['Sem gatilho', 'c:gatilho:__vazio'], ['✏️ Digitar', 'c:gatilho:__digitar']],
        [['❌ Cancelar', 'a:cancelar']],
      ]), editar);

    case 'preview':
      return previewCupom(chatId, s, editar);
  }
}

function dadosCupom(s) {
  const d = s.dados;
  return {
    loja:    d.loja,
    tipo:    d.tipo === 'pct' ? 'pct' : 'reais',
    valor:   d.valor || 0,
    minimo:  d.minimo ?? null,
    maximo:  d.maximo ?? null,
    limite:  d.limite ?? null,
    codigo:  d.codigo || '',
    gatilho: d.gatilho || '',
    minimoDesconhecido: !!d.minimoDesconhecido,
    restrito: d.restrito === true,
    // Mesmos campos do "Criar cupom" do site (link de resgate e Importante).
    linkManual: d.linkResgate || '',
    aviso:      d.importante || '',
  };
}

async function previewCupom(chatId, s, editar) {
  s.passo = 'preview';
  let msg;
  try { msg = dep.formatarCupomTSP(dadosCupom(s)); }
  catch (e) { return falar(chatId, '⚠️ Erro ao montar a mensagem: ' + e.message, null, editar); }
  s.dados.mensagem = msg;
  const selo = s.dados.restrito === true
    ? '\n\n🎯 _Marcado como só produtos específicos: fica na base, mas fora da escolha automática, do combo “Cupons ativos” e do site público._'
    : '';
  const d = s.dados;
  return falar(chatId,
    '*Prévia da mensagem* 👇\n\n- - - - - - - - - -\n' + msg + '\n- - - - - - - - - -' + selo,
    teclado([
      [['🔗 Link de resgate' + (d.linkResgate ? ' ✅' : ''), 'c:link:__menu'],
       ['⚠️ Importante' + (d.importante ? ' ✅' : ''), 'c:imp:__menu']],
      ...linhasEnvio(d),
      [['📋 Mandar pra fila', 'a:fila'], ['🗂 Só cadastrar na base', 'a:base']],
      [['🔁 Refazer', 'a:refazer'], ['❌ Cancelar', 'a:cancelar']],
    ]), editar);
}

// ── FLUXO OFERTA ─────────────────────────────────────────────────────────────
// Um link basta: o pipeline do radar le preco, titulo e imagem, e o template da
// loja monta a mensagem — a mesma das ofertas automaticas.
// Campos da oferta iguais aos do site (Criar oferta) e da extensao: gatilho,
// nome, De, Por (sem cupom) e cupom da base ou digitado com tipo e valor.
async function montarOfertaPorLink(link, cupom, importante, extra = {}) {
  const r = await fetch(`http://127.0.0.1:${dep.PORT}/mkt/montar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ link, cupom: cupom || '', importante: importante || '', ...extra }),
  });
  return r.json();
}

function ajustesOferta(d) {
  const ex = {};
  if (d.gatilho) ex.gatilho = d.gatilho;
  if (d.titulo) ex.titulo = d.titulo;
  if (d.preco) ex.preco = d.preco;
  if (d.precoDe !== undefined) ex.precoDe = d.precoDe === null ? 0 : d.precoDe;
  if (d.cupomManual) ex.cupomManual = d.cupomManual;
  return ex;
}

// ── LINHA IMPORTANTE: TEXTOS PRONTOS ─────────────────────────────────────────
// Frases que se repetem entre ofertas viram botao no passo IMPORTANTE — tanto
// no card da fila quanto na criacao por link. Digitar texto livre continua
// valendo; o botao so poupa a digitacao do que e recorrente.
// O botao carrega o INDICE, nao o texto: callback_data do Telegram aceita so
// 64 bytes. Por isso frase nova entra no FIM da lista — reordenar faria um
// teclado ja aberto aplicar a frase vizinha.
const IMPORTANTES_PRONTOS = [
  { rotulo: '🔁 Recorrência',       texto: 'Compre na recorrência para manter este valor.' },
  { rotulo: '📦 Programe e Poupe',  texto: 'Utilize o Programe e Poupe para chegar neste valor.' },
  { rotulo: '2️⃣ Adicione 2 itens',  texto: 'Adicione 2 itens para chegar neste valor.' },
  { rotulo: '3️⃣ Adicione 3 itens',  texto: 'Adicione 3 itens para chegar neste valor.' },
];

// Rotulo curto no botao (o Telegram corta sem aviso) e o texto inteiro listado
// na pergunta, para o operador saber exatamente o que vai ao ar. O que ja esta
// na oferta vem marcado.
function linhasImportantesProntos(atual, prefixo) {
  const cur = String(atual || '').trim();
  const linhas = [];
  for (let i = 0; i < IMPORTANTES_PRONTOS.length; i += 2) {
    linhas.push(IMPORTANTES_PRONTOS.slice(i, i + 2).map((it, j) =>
      [(it.texto === cur ? '✅ ' : '') + it.rotulo, prefixo + (i + j)]));
  }
  return linhas;
}

function listaImportantesProntos() {
  return IMPORTANTES_PRONTOS.map(it => it.rotulo + ' — ' + it.texto).join('\n');
}

// ── CUPONS DA BASE NOS BOTOES ────────────────────────────────────────────────
// Todos os cupons ATIVOS da loja viram botao, inclusive os que nao abatem o
// preco atual — filtrar por criterio escondia do operador cupom que existe na
// base, e ele so descobria abrindo o painel. Quem nao se aplica vem marcado no
// proprio rotulo; a escolha continua sendo sempre dele.
// Telegram aguenta teclado grande, mas 50+ botoes viram rolagem sem fim no
// celular. O corte fica em 30 e o que sobra continua alcancavel pelo passo
// "Digitar codigo" — nenhum cupom da base fica inacessivel por causa do limite.
const MAX_BOTOES_CUPOM = 30;

function valorCupomTxt(c) {
  return c.tipo === 'pct' ? (c.valor + '%') : ('R$ ' + c.valor);
}

function rotuloCupomBotao(c, escolhido) {
  const igual = escolhido && String(escolhido).toUpperCase() === String(c.codigo).toUpperCase();
  const detalhe = c.aplicavel === false
    ? ' · ' + valorCupomTxt(c) + (c.motivo ? ' (' + c.motivo + ')' : '')
    : ' (-R$ ' + c.descontoAplicado + ')';
  return (igual ? '✅ ' : '🏷️ ') + (c.restrito ? '🎯 ' : '') + c.codigo + detalhe;
}

function emLinhas(botoes, porLinha) {
  const linhas = [];
  for (let i = 0; i < botoes.length; i += porLinha) linhas.push(botoes.slice(i, i + porLinha));
  return linhas;
}

// Rotulo com motivo fica longo e o Telegram trunca sem aviso: quando ha algum
// cupom que nao abate, os botoes vao um por linha.
function linhasDeCupons(cupons, escolhido, prefixo) {
  const porLinha = cupons.some(c => c.aplicavel === false) ? 1 : 2;
  // QUEM entra no teclado ja foi decidido por desconto, la em cuponsAtivosDaLoja
  // (o corte precisa premiar o que abate mais). A ORDEM em que aparecem e outra
  // conversa: o operador procura pelo codigo que viu na loja, e varrer nomes
  // fora de ordem e mais lento do que ler um desconto ordenado. Alfabetica aqui,
  // como em todo select do ecossistema.
  const emOrdem = cupons.slice().sort((a, b) =>
    String(a.codigo).localeCompare(String(b.codigo), 'pt-BR', { numeric: true, sensitivity: 'base' }));
  return emLinhas(emOrdem.map(c => [rotuloCupomBotao(c, escolhido), prefixo + c.codigo]), porLinha);
}

// Recebe a lista COMPLETA da loja e quantos viraram botao: contar so os
// exibidos dizia "20 cupons ativos" quando havia 52 na base, e o operador
// concluia que o cupom que ele procurava nao tinha sido capturado.
function resumoCupons(cupons, mostrados) {
  if (!cupons.length) return 'Nenhum cupom ativo na base para esta loja.';
  const abatem  = cupons.filter(c => c.aplicavel !== false).length;
  const exibidos = mostrados == null ? cupons.length : mostrados;
  const ocultos = cupons.length - exibidos;
  return 'Cupons ativos na base para esta loja: *' + cupons.length + '*'
    + ' — ' + abatem + ' abate(m) este preço.'
    + (ocultos > 0
        ? '\nBotões: os *' + exibidos + '* de maior desconto. Os outros *' + ocultos
          + '* estão na base e entram por *🔎 Digitar código*.'
        : '');
}

async function previewOferta(chatId, s, editar) {
  s.passo = 'preview';
  const d = s.dados;
  const r = await montarOfertaPorLink(d.link, d.cupomManual ? '' : d.codigoCupom, d.importante, ajustesOferta(d));
  if (!r.ok) {
    s.passo = 'link';
    return falar(chatId, '⚠️ Não consegui ler esse produto:\n`' + (r.erro || 'erro desconhecido') + '`\n\nMande outro link.',
      teclado([[['❌ Cancelar', 'a:cancelar']]]), editar);
  }
  d.mensagem  = r.mensagem;
  d.imagemUrl = r.produto?.imagemUrl || null;
  // Dados do produto seguem para o envio: e com eles que o servidor classifica
  // o nicho e grava o historico.
  d.produto    = r.produto || null;
  d.loja       = r.loja || null;
  d.cupomInfo  = r.cupom || null;
  d.precoFinal = r.precoFinal ?? null;
  d.nicho      = r.nicho || null;
  d.montagem   = { cuponsBase: r.cuponsBase || r.cupons || [], avisoCupom: r.avisoCupom || null };
  return telaOferta(chatId, s, editar);
}

// Desenha a previa da oferta com o que ja foi montado — trocar opcao de envio
// ou destino nao rele o produto na loja.
async function telaOferta(chatId, s, editar, nota) {
  const d = s.dados;
  const m = d.montagem || { cuponsBase: [] };
  // Todos os cupons ativos da loja viram botao — os que nao abatem este preco
  // inclusive, marcados no rotulo. O cupom nunca entra sozinho: quem escolhe e
  // o operador, e ele pode trocar ou tirar a qualquer momento.
  const todos  = m.cuponsBase || [];
  const daBase = todos.slice(0, MAX_BOTOES_CUPOM);
  const escolhido = d.cupomManual ? d.cupomManual.codigo : d.codigoCupom;
  const linhas = daBase.length ? linhasDeCupons(daBase, d.cupomManual ? null : d.codigoCupom, 'o:cupom:') : [];
  // Digitar codigo sempre disponivel: alcanca o cupom que ficou fora do corte e
  // tambem o que o operador viu na loja e ainda nao foi capturado (com tipo e
  // valor, como o "Digitar o cupom a mao" do site e da extensao).
  const extras = [['🔎 Digitar cupom', 'o:cupom:__digitar']];
  if (escolhido) extras.push(['🚫 Sem cupom', 'o:cupom:']);
  linhas.push(extras);
  // Codigo digitado que nao esta na base: o operador informa o desconto (ou
  // manda so o codigo), igual ao cupom digitado a mao no site e na extensao.
  if (!d.cupomManual && d.codigoCupom && /nao esta na base/i.test(m.avisoCupom || '')) {
    linhas.push([['% Informar desconto', 'o:cman:pct'], ['R$ Informar desconto', 'o:cman:reais'], ['Só o código', 'o:cman:so']]);
  }
  const v = k => d[k] !== undefined && d[k] !== null && d[k] !== '' ? ' ✏️' : '';
  linhas.push([['🚨 Gatilho' + v('gatilho'), 'o:campo:gatilho'], ['📝 Nome' + v('titulo'), 'o:campo:titulo']]);
  linhas.push([['🔖 De' + (d.precoDe !== undefined ? ' ✏️' : ''), 'o:campo:precoDe'], ['💲 Por' + v('preco'), 'o:campo:preco'],
               ['⚠️ Importante' + (d.importante ? ' ✏️' : ''), 'o:imp:__menu']]);
  linhas.push(...linhasEnvio(d));
  linhas.push([['❌ Cancelar', 'a:cancelar']]);

  const aviso = m.avisoCupom ? `\n\n⚠️ _${m.avisoCupom}_` : '';
  const nicho = !Array.isArray(d.trilhas) && d.nicho ? `\n🧭 _Nicho reconhecido: ${d.nicho.nome} (vai junto no automático)_` : '';
  return falar(chatId,
    '*Prévia da oferta* 👇\n\n- - - - - - - - - -\n' + d.mensagem + '\n- - - - - - - - - -' + aviso + nicho
    + '\n\n' + resumoCupons(todos, daBase.length) + (nota ? '\n\n' + nota : ''),
    teclado(linhas), editar);
}

// ── FLUXO MENSAGEM LIVRE ─────────────────────────────────────────────────────
// Mesmos campos e mesma montagem da aba "Mensagem livre" do Gestão Tica Promos
// (gerarLivre em tudo-sobre-promos/index.html). Se o template mudar la, mude
// aqui junto — senao a mesma mensagem sai diferente pelo celular.
//
// Um card so, editado no lugar: previa em cima, um botao por campo embaixo.
// Tocar num campo abre a pergunta; o valor digitado volta para o card e a
// bolha digitada some. Sem parse_mode: o template usa * e ` do WhatsApp, e
// texto livre com Markdown quebrado faria o Telegram recusar o card inteiro.
const CAMPOS_LIVRE = {
  gatilho:    '🚨 Gatilho',
  titulo:     '📝 Título',
  corpo:      '💬 Conteúdo',
  cupom:      '🏷️ Cupom',
  loja:       '🛒 Loja',
  importante: '⚠️ Importante',
  link:       '🔗 Link',
};
const LOJAS_LIVRE = ['Amazon', 'Mercado Livre', 'Shopee'];   // as do select do painel

function montarLivre(d) {
  let msg = '';
  if (d.gatilho)    msg += '`🚨 ' + d.gatilho + '`\n\n';
  if (d.titulo)     msg += '*' + d.titulo + '*\n\n';
  if (d.corpo)      msg += d.corpo + '\n\n';
  if (d.cupom)      msg += '🏷️ *CUPOM* ' + d.cupom.toUpperCase() + '\n\n';
  if (d.loja)       msg += '🛒 *LOJA* ' + d.loja.toUpperCase() + '\n\n';
  if (d.importante) msg += '⚠️ *IMPORTANTE* ' + d.importante + '\n\n';
  if (d.link)       msg += '🔗 *LINK* ' + d.link + '\n\n';
  return msg.trimEnd();
}

function abrirLivre(chatId, editar) {
  const s = abrir(chatId, 'msg');
  // Caminho mais comum primeiro: o que for digitado ja vira o conteudo.
  s.passo = 'campo:corpo';
  return telaLivre(chatId, s, 'Mande o conteúdo da mensagem — ou toque num campo.', editar);
}

async function telaLivre(chatId, s, nota, editar) {
  const d = s.dados;
  const msg = montarLivre(d);
  const bt = (k) => [CAMPOS_LIVRE[k] + (d[k] ? ' ✅' : ''), 'l:campo:' + k];
  const linhas = [
    [bt('gatilho'), bt('titulo')],
    [bt('corpo'), bt('cupom')],
    [bt('loja'), bt('importante')],
    [bt('link')],
  ];
  if (msg) linhas.push(...linhasEnvio(d));
  linhas.push([['❌ Cancelar', 'a:cancelar']]);
  const texto = '📢 MENSAGEM LIVRE\n\n'
    + (msg ? '- - - - - - - - - -\n' + msg + '\n- - - - - - - - - -' : '(vazia — preencha ao menos um campo)')
    + (nota ? '\n\n' + nota : '');
  const r = await falarPlano(chatId, texto, teclado(linhas), editar || s.msgId);
  if (r?.message_id) s.msgId = r.message_id;
  return r;
}

async function perguntarCampoLivre(chatId, s, campo, msgId) {
  const d = s.dados;
  s.passo = 'campo:' + campo;
  const atual = String(d[campo] || '').trim();
  const hoje = atual ? (atual.length > 300 ? atual.slice(0, 300) + ' [...]' : atual) : 'vazio';
  const linhas = [];
  let dica = 'Mande o novo texto.';
  if (campo === 'loja') {
    linhas.push(LOJAS_LIVRE.map(l => [(l === atual ? '✅ ' : '') + l, 'l:loja:' + LOJAS_LIVRE.indexOf(l)]));
    dica = 'Toque numa loja ou digite o nome de outra.';
  }
  if (campo === 'importante') {
    linhas.push(...linhasImportantesProntos(atual, 'l:imp:'));
    dica = 'Toque num texto pronto ou digite o seu.\n\nProntos:\n' + listaImportantesProntos();
  }
  if (campo === 'link') dica = 'Mande a URL completa (https://...).';
  if (atual) linhas.push([['🧹 Deixar vazio', 'l:vazio:' + campo]]);
  linhas.push([['⬅️ Voltar', 'l:voltar']]);
  const r = await falarPlano(chatId, CAMPOS_LIVRE[campo] + '\nHoje: ' + hoje + '\n\n' + dica, teclado(linhas), msgId);
  if (r?.message_id) s.msgId = r.message_id;
  return r;
}

async function tratarBotaoLivre(chatId, msgId, s, partes) {
  if (!s || s.fluxo !== 'msg') return falar(chatId, 'Essa sessão expirou.', MENU_KB(), msgId);
  s.msgId = msgId;
  const [, acao, arg] = partes;
  const d = s.dados;
  if (acao === 'campo' && CAMPOS_LIVRE[arg]) return perguntarCampoLivre(chatId, s, arg, msgId);
  if (acao === 'loja') {
    const loja = LOJAS_LIVRE[Number(arg)];
    if (loja) d.loja = loja;
  } else if (acao === 'imp') {
    const pronto = IMPORTANTES_PRONTOS[Number(arg)];
    if (pronto) d.importante = pronto.texto;
  } else if (acao === 'vazio' && CAMPOS_LIVRE[arg]) {
    d[arg] = '';
  }
  s.passo = 'editor';
  return telaLivre(chatId, s, null, msgId);
}

// Texto digitado com a mensagem livre aberta. Devolve true quando consumiu.
async function textoLivre(chatId, s, t, msgEntrada) {
  if (s.passo === 'texto') s.passo = 'campo:corpo';          // sessao aberta antes deste deploy
  if (!String(s.passo || '').startsWith('campo:')) {
    await apagarEntrada(chatId, msgEntrada);
    return telaLivre(chatId, s, '👆 Toque no campo que quer preencher antes de digitar.');
  }
  const campo = s.passo.slice(6);
  if (!CAMPOS_LIVRE[campo]) return;
  const valor = campo === 'corpo' ? t : t.replace(/\s+/g, ' ').trim();
  if (campo === 'link' && !/^https?:\/\/\S+$/i.test(valor)) {
    return falarPlano(chatId, 'Isso não parece um link. Mande a URL completa, começando com https://');
  }
  s.dados[campo] = campo === 'cupom' ? valor.toUpperCase().replace(/\s+/g, '') : valor;
  s.passo = 'editor';
  await apagarEntrada(chatId, msgEntrada);
  return telaLivre(chatId, s, '✏️ ' + CAMPOS_LIVRE[campo] + ' atualizado.');
}

// ── ENVIO ────────────────────────────────────────────────────────────────────
// prioridade: o "⚡ Prioridade máxima" do bot — o mesmo da caixa do painel e da
// extensão: o envio fura a fila do portão de publicação.
async function confirmarEnvio(chatId, s, acao, editar, forcar = false) {
  const d = s.dados;

  if (s.fluxo === 'cupom') {
    const c = dadosCupom(s);

    // "So cadastrar" nao passa pelo dedup nem marca o cupom como visto. O gate
    // de duplicata existe para impedir DISPARO repetido; aqui nao ha disparo, e
    // marcar como visto silenciaria uma captura futura do mesmo codigo num
    // grupo monitorado — o cupom ficaria na base sem nunca ter sido publicado.
    if (acao === 'base') {
      let reg;
      try { reg = await dep.cadastrarCupomBase(c); }
      catch (e) { return falar(chatId, '⚠️ Erro ao gravar na base: ' + e.message, null, editar); }
      sessoes.delete(String(chatId));
      return falar(chatId,
        '🗂 Cupom *' + (reg?.codigo || c.codigo || 'sem código') + '* gravado na base — '
        + 'não foi enviado e não entrou na fila.\n\n'
        + 'Loja: *' + c.loja + '*\n'
        + 'Vale até: ' + (reg?.validadeAte ? new Date(reg.validadeAte).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '24h')
        + (c.restrito ? '\n🎯 Só produtos específicos — não entra em oferta automática.' : ''),
        null, editar);
    }

    if (!forcar) {
      const ctx = { origem: 'bot-telegram', textoOriginal: '[criado no bot]', somenteFila: true };
      let r;
      try { r = await dep.enfileirarCupomTSP(c, ctx); }
      catch (e) { return falar(chatId, '⚠️ Erro ao registrar o cupom: ' + e.message, null, editar); }

      if (r?.ignorado) {
        // Duplicata: o gate existe para o monitoramento, nao para o operador. Ele
        // decide se manda mesmo assim — mas precisa saber que ja saiu antes.
        return falar(chatId, '⚠️ Esse cupom já foi capturado recentemente (duplicata).\n\nEnviar mesmo assim?',
          teclado([[['🚀 Enviar assim mesmo', 'a:forcar'], ['❌ Cancelar', 'a:cancelar']]]), editar);
      }

      if (acao === 'fila') {
        sessoes.delete(String(chatId));
        return falar(chatId, `📋 Cupom *#${r.oferta.id}* na fila.\n\nAprove em: https://gestao.ticapromos.com.br/`, null, editar);
      }
      s.cupomOferta = r.oferta || null;
    }
  }

  if (s.fluxo === 'msg') {
    d.mensagem = montarLivre(d);
    if (!d.mensagem) return telaLivre(chatId, s, '⚠️ Mensagem vazia — preencha ao menos um campo.', editar);
  }
  const quando = d.quando || 'janela';
  if (quando === 'agendar' && !d.agendarEm) {
    return tratarBotaoEnvio(chatId, editar, s, ['e', 'q', 'agendar']);
  }

  // As tres opcoes de envio saem pelo mesmo caminho do servidor (enviarDoBot),
  // com o comportamento das abas do site. O card troca ANTES: o envio "agora"
  // passa grupo a grupo e leva segundos, e um segundo toque publicaria de novo.
  const seloPrio = quando === 'janela' && d.prioridade ? '⚡ ' : '';
  const enviar = falarPlano;   // nomes de trilha podem ter _ ou *: sem Markdown
  await falarPlano(chatId, quando === 'agora' ? '⏳ Enviando... não toque de novo.' : '⏳ Registrando o envio...', null, editar);
  try {
    const res = await dep.enviarDoBot({
      fluxo: s.fluxo, mensagem: d.mensagem, quando, agendarEm: d.agendarEm || null,
      prioridade: quando === 'janela' && !!d.prioridade, trilhas: Array.isArray(d.trilhas) ? d.trilhas : null,
      cupomOferta: s.cupomOferta || null,
      oferta: s.fluxo === 'oferta' ? { produto: d.produto || {}, loja: d.loja, cupom: d.cupomInfo, precoFinal: d.precoFinal } : null,
    });
    sessoes.delete(String(chatId));
    const destino = '🧭 Destino: ' + resumoDestino(d)
      + (s.fluxo === 'oferta' && !Array.isArray(d.trilhas) ? (res.nicho || d.nicho ? ' (nicho ' + (res.nicho || d.nicho.nome) + ' + gerais)' : ' (só gerais)') : '');
    if (res.agendado) {
      return enviar(chatId, (res.foraDaJanela
        ? '🕐 Fora da janela (' + res.janelas + ') — agendado para ' + res.horario + '.'
        : '📅 Agendado para ' + res.horario + '.') + '\n' + destino + '\nAparece em Agendados no site.', null, editar);
    }
    if (res.naFila) {
      const min = Math.round((res.esperaSeg || 0) / 60);
      return enviar(chatId, seloPrio + '🕐 Na fila de publicação (' + res.posicao + 'º, sai '
        + ((res.esperaSeg || 0) < 90 ? 'em instantes' : 'em ~' + min + ' min') + ').\n' + destino, null, editar);
    }
    return enviar(chatId, seloPrio + '✅ Enviado em ' + res.enviados + ' grupo(s)'
      + (res.falhas ? ' (' + res.falhas + ' falha(s))' : '') + '.\n' + destino, null, editar);
  } catch (e) {
    sessoes.delete(String(chatId));
    return falarPlano(chatId, '⚠️ Erro no envio: ' + e.message, null, editar);
  }
}

// ── CARD DE REVISAO DE OFERTA DO RADAR ───────────────────────────────────────
// Oferta capturada de grupo monitorado chega aqui com a mensagem EXATA que
// sairia. Os botoes editam o ITEM DA FILA (persistido em disco pelo servidor),
// nunca a sessao: um redeploy do Railway no meio da revisao nao pode perder o
// ajuste, e o mesmo item continua valendo no painel web. A sessao so guarda
// "estou esperando o texto do campo X da oferta #N".

async function apiLocal(metodo, caminho, body) {
  const r = await fetch('http://127.0.0.1:' + dep.PORT + caminho, {
    method: metodo,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  return { ...d, http: r.status };
}

// Sem parse_mode: titulo de produto vem com *, _, [ e ~ escritos pelo vendedor,
// e Markdown malformado faz o Telegram RECUSAR a mensagem inteira — o card
// simplesmente nao apareceria, que e pior do que aparecer sem negrito.
async function falarPlano(chatId, texto, kb, editarMsgId) {
  const base = { chat_id: chatId, text: texto, disable_web_page_preview: true };
  if (kb) base.reply_markup = kb;
  if (editarMsgId) {
    const d = await tg('editMessageText', { ...base, message_id: editarMsgId });
    if (d.ok) return d.result;
  }
  const d = await tg('sendMessage', base);
  return d.result || null;
}

// ── HTML DO CARD ─────────────────────────────────────────────────────────────
// O card de revisao sai em parse_mode HTML. Diferente do Markdown — que quebra
// com qualquer * ou _ do vendedor —, no HTML basta escapar &, < e > do texto
// dinamico para a mensagem ser sempre valida. Mesmo assim, se o Telegram
// recusar (entidade malformada, recurso nao suportado), o card cai em texto
// puro: aparecer sem formatacao e melhor do que nao aparecer.
function esc(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function htmlParaPlano(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// Formatacao do WhatsApp (e do Markdown legado do bot) vira tag HTML, sobre
// texto JA escapado. Cada regra so envolve trecho sem '<' dentro: assim nenhuma
// tag abre dentro de outra e o aninhamento sai sempre valido. As bordas exigem
// espaco/pontuacao antes e depois, como o proprio WhatsApp — sublinhado no meio
// de URL nao vira italico.
function formatacaoParaHtml(textoEscapado) {
  const antes = '(^|[\\s(\\[{"\'.,:;!?\\-])';
  const depois = '(?=$|[\\s)\\]}"\'.,:;!?\\-])';
  const regra = (marca, tag) => {
    const m = marca === '*' ? '\\*' : marca;
    const re = new RegExp(antes + m + '(?=[^\\s' + m + '])([^' + m + '\\n<]*?[^\\s' + m + '<])' + m + depois, 'gm');
    return (t) => t.replace(re, (_, a, miolo) => a + '<' + tag + '>' + miolo + '</' + tag + '>');
  };
  return [regra('*', 'b'), regra('~', 's'), regra('_', 'i')].reduce((t, f) => f(t), String(textoEscapado || ''));
}

async function falarHtml(chatId, html, kb, editarMsgId) {
  const base = { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true };
  if (kb) base.reply_markup = kb;
  if (editarMsgId) {
    const d = await tg('editMessageText', { ...base, message_id: editarMsgId });
    if (d.ok) return d.result;
    // 🔄 Atualizar sem nada novo: o card ja esta certo. Antes isso caia no
    // sendMessage e duplicava o card no chat.
    if (/not modified/i.test(d.description || '')) return { message_id: editarMsgId };
    if (/entit|tag|parse/i.test(d.description || '')) return falarPlano(chatId, htmlParaPlano(html), kb, editarMsgId);
  }
  const d = await tg('sendMessage', base);
  if (d.ok) return d.result;
  return falarPlano(chatId, htmlParaPlano(html), kb);
}

// Toast do Telegram: a confirmacao aparece sobre a tela e some sozinha. Antes o
// desfecho virava mensagem no chat, e a fileira de recibos ("enviada",
// "descartada", "na fila de publicacao") acabava competindo com os cards que
// ainda esperavam decisao — que e exatamente o que o operador rola para achar.
// O toast so vale nos ~15s seguintes ao toque; passou disso, some em silencio,
// e o card ter sumido ja e a confirmacao.
// Ultima mensagem de LISTA da fila, por chat. Serve para o desfecho saber se o
// card que esta encerrando nasceu de um push (mensagem propria, some) ou da
// lista (mensagem compartilhada, volta a ser lista).
const msgDaFila = new Map();

// Qual oferta cada mensagem de card esta mostrando: 'chatId:msgId' -> ofertaId.
// A limpeza usa isso para nao apagar card de item que ainda espera decisao.
// Memoria mesmo — reinicio esvazia, e ai a limpeza so poupa o que ela consegue
// provar que esta pendente. Nada se perde: o item continua na fila do servidor
// e volta ao chat pelo /fila.
const cardsAbertos = new Map();
const LIMITE_CARDS_ABERTOS = 400;

function registrarCard(chatId, msgId, ofertaId) {
  if (!chatId || !msgId || !ofertaId) return;
  cardsAbertos.set(String(chatId) + ':' + msgId, String(ofertaId));
  // Teto simples: Map preserva ordem de insercao, entao o primeiro e o mais
  // velho. Sem isso o mapa cresceria para sempre num processo de meses.
  while (cardsAbertos.size > LIMITE_CARDS_ABERTOS) {
    cardsAbertos.delete(cardsAbertos.keys().next().value);
  }
}

function contextoCallback(cqId) {
  return {
    cqId, respondido: false,
    async toast(texto) {
      if (this.respondido || !this.cqId) return;
      this.respondido = true;
      const p = { callback_query_id: this.cqId };
      // O Telegram corta em 200 caracteres e recusa o que passar disso.
      if (texto) { p.text = String(texto).slice(0, 190); p.show_alert = false; }
      try { await tg('answerCallbackQuery', p); } catch (e) { /* toast e cosmetico */ }
    },
  };
}

// Card resolvido sai do chat sem deixar rastro: o que sobra na conversa e so o
// que ainda espera decisao. O desfecho vai no toast; o historico completo, com
// status de cada item, continua na fila e no painel.
// deleteMessage so vale para mensagem com menos de 48h; card mais velho cai no
// fallback de editar no lugar, que ao menos tira os botoes e encolhe o card
// para uma linha.
async function encerrarCard(chatId, msgId, desfecho, ctx) {
  if (ctx) await ctx.toast(desfecho);
  if (!msgId) return null;
  // Card aberto A PARTIR da lista reusa a mensagem da lista: apagar levaria
  // junto a fila que o operador esta percorrendo e o proximo item exigiria
  // /fila de novo. Ali a mensagem volta a ser a lista, ja sem o item resolvido.
  if (msgDaFila.get(String(chatId)) === msgId) return mostrarFila(chatId, msgId);
  const d = await tg('deleteMessage', { chat_id: chatId, message_id: msgId });
  if (d.ok) return null;
  return falarPlano(chatId, desfecho, null, msgId);
}

// A bolha com o valor que o operador digitou ("38,68") perde todo o contexto no
// instante em que o card e remontado: o card volta editado no lugar de sempre e
// o numero solto fica no historico, sobrevivendo ate ao descarte da oferta. Some
// assim que o valor e consumido. Em chat privado o bot pode apagar mensagem
// RECEBIDA; falhar aqui e irrelevante — no maximo a bolha continua ali e o
// /limpar leva depois.
async function apagarEntrada(chatId, msgId) {
  if (!msgId) return;
  try { await tg('deleteMessage', { chat_id: chatId, message_id: msgId }); }
  catch (e) { /* apagar a entrada e cosmetico */ }
}

// Id, preco e um pedaco do titulo bastam para reconhecer o item depois. O card
// inteiro nao volta: quem quiser o detalhe abre a fila.
function reciboCard(o, desfecho) {
  const d = (o && o.dados) || {};
  const partes = ['#' + (o && o.id), brlCurto(d.precoFinal ?? d.preco), String(d.titulo || '').slice(0, 40)];
  return desfecho + ' ' + partes.filter(Boolean).join(' · ');
}

// Hora curta da captura no fuso de SP. Item de outro dia leva a data junto:
// "16:39" sozinho mentiria sobre uma oferta de ontem.
function horaCurta(iso) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (isNaN(dt.getTime())) return '';
  const tz = 'America/Sao_Paulo';
  const dia = (x) => x.toLocaleDateString('pt-BR', { timeZone: tz });
  const hora = dt.toLocaleTimeString('pt-BR', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
  return dia(dt) === dia(new Date()) ? hora
    : dt.toLocaleDateString('pt-BR', { timeZone: tz, day: '2-digit', month: '2-digit' }) + ' ' + hora;
}

const ROTULO_AJUSTE = { preco: 'preço', precoDe: 'preço de', titulo: 'título', cupom: 'cupom', gatilho: 'topo', importante: 'importante', trilhas: 'trilhas' };

// Topo do card: o que e, onde, quando. Titulo em negrito numa linha propria —
// e por ele que o operador reconhece o item antes de ler qualquer numero.
function tituloCard(o) {
  const d = o.dados || {};
  const titulo = String(d.titulo || '(sem título)').trim();
  const curto = titulo.length > 90 ? titulo.slice(0, 88).trimEnd() + '…' : titulo;
  const meta = [d.loja || '?', '#' + o.id, horaCurta(o.timestamp)].filter(Boolean);
  if (o.ajustes) {
    meta.push('✏️ ' + Object.keys(o.ajustes).map(k => ROTULO_AJUSTE[k] || k).join(', '));
  }
  return '<b>' + esc(curto) + '</b>\n' + esc(meta.join(' · '));
}

// Preco numa linha so, na ordem em que o desconto acontece: cheio → por →
// com cupom. So o ultimo valor, o que o cliente paga, vai em negrito. O cupom
// sai em <code> porque no Telegram um toque copia o codigo.
function blocoPreco(o) {
  const d = o.dados || {};
  const final = d.precoFinal ?? d.preco;
  const cadeia = [];
  if (d.precoDe && Number(d.precoDe) > Number(d.preco ?? 0)) cadeia.push(d.precoDe);
  const temCupom = !!(d.cupom?.codigo || d.cupom?.resgate?.link);
  const cupomAbate = temCupom && d.preco != null && Number(final) < Number(d.preco);
  if (cupomAbate) cadeia.push(d.preco);
  const linhas = [];
  if (final != null) {
    const topo = cadeia.length ? Number(cadeia[0]) : null;
    const pct = topo && topo > 0 ? Math.round((1 - Number(final) / topo) * 100) : 0;
    linhas.push('💰 ' + cadeia.map(v => esc(brlCurto(v)) + ' → ').join('')
      + '<b>' + esc(brlCurto(final)) + '</b>' + (pct > 0 ? '  (−' + pct + '%)' : ''));
  } else {
    linhas.push('💰 sem preço');
  }
  if (d.cupom?.codigo) {
    const abate = cupomAbate ? '  −' + esc(brlCurto(Number(d.preco) - Number(final))) : '  (preço já final)';
    linhas.push('🏷️ <code>' + esc(d.cupom.codigo) + '</code>' + abate);
  } else if (d.cupom?.resgate?.link) {
    // Cupom da Shopee resgatado por link: sem codigo, o que importa e o valor
    // e que o link de resgate ja e o nosso.
    const abate = cupomAbate ? '  −' + esc(brlCurto(Number(d.preco) - Number(final))) : '  (preço já final)';
    linhas.push('🏷️ ' + esc(d.cupom.resgate.rotulo || 'cupom') + ' · resgate pelo nosso link' + abate);
  }
  return linhas.join('\n');
}

// Para onde a oferta vai. A primeira linha responde a pergunta inteira (trilha
// e quantos grupos); as de baixo explicam o porque — quem ficou de fora, qual
// categoria o classificador leu e de qual grupo a oferta veio.
function blocoTrilha(o) {
  const r = o.rota;
  if (!r) return '';
  const lista = Array.isArray(r.trilhas) ? r.trilhas : [];
  const entregam = lista.filter(t => t.entrega);
  const fora = lista.filter(t => !t.entrega);
  const linhas = [];
  if (r.manual) {
    // Escolha do operador: a linha diz que foi a mao e o que o automatico faria,
    // para ele perceber de relance se desviou do roteamento de sempre.
    const nomeDe = new Map((r.todas || []).map(t => [t.id, t.nome]));
    const auto = (r.automaticas || []).map(id => nomeDe.get(id) || id);
    linhas.push('🧭 ' + entregam.map(t => '<b>' + esc(t.nome) + '</b>').join(' + ')
      + ' → ' + r.grupos + ' grupo' + (r.grupos === 1 ? '' : 's') + '  ✋ escolha manual');
    linhas.push('     automático seria: ' + esc(auto.length ? auto.join(' + ') : 'nenhuma'));
  } else if (!entregam.length) {
    linhas.push('🧭 <b>Nenhuma trilha entrega</b> — confira fontes e destinos na aba Grupos');
  } else {
    linhas.push('🧭 ' + entregam.map(t => '<b>' + esc(t.nome) + '</b>' + (t.porFonte ? ' (pela fonte)' : '')).join(' + ')
      + ' → ' + r.grupos + ' grupo' + (r.grupos === 1 ? '' : 's'));
  }
  if (fora.length && !r.manual) linhas.push('     fora: ' + esc(fora.map(t => t.nome).join(' · ')));
  const cat = r.categoria
    ? 'categoria ' + esc(r.categoriaNome || r.categoria)
      + (r.confianca != null ? ' (' + Math.round(r.confianca * 100) + '%' + (r.confiavel ? '' : ', abaixo do limiar') + ')' : '')
    : 'sem categoria de nicho';
  const fonte = r.fonte
    ? 'fonte ' + esc(o.grupoOrigemNome || r.fonte)
    : 'sem fonte (feed ou painel)';
  linhas.push('     ' + cat + ' · ' + fonte);
  if (r.curadoriaNicho) linhas.push('     ✋ fora do grupo de nicho: ' + esc(r.curadoriaNicho));
  return linhas.join('\n');
}

// Os mesmos motivos que seguram a oferta na fila aparecem no card: sem eles o
// operador aprovaria pelo celular sem saber por que ela nao auto-enviou. Com o
// auto-envio de oferta em 'off' TODA captura para na fila pelo mesmo motivo: a
// linha viraria carimbo em 100% dos cards e nao informaria nada.
function blocoAtencao(o) {
  const d = o.dados || {};
  const avisos = [];
  if (o.motivoFila && !/auto-envio desligado/i.test(o.motivoFila)) avisos.push('🛑 Retida: ' + esc(o.motivoFila));
  if (o.cupomForaDaBase) avisos.push('o post cita cupom que não está na base');
  if (o.cupomAmbiguo)    avisos.push('o post cita cupons de outro bloco');
  if (o.precoDivergente) avisos.push('o post anuncia R$ ' + esc(o.precoDivergente.declarado)
                                     + ' e calculamos R$ ' + esc(o.precoDivergente.calculado));
  // Preco do post no lugar do da loja: os dois numeros lado a lado, para o
  // operador decidir sem abrir o link. Quer o da loja? Digita no Por.
  if (o.precoDoPost?.aplicado && o.precoDoPost.programeEPoupe) {
    avisos.push('📦 Programe e Poupe: ' + esc(brlCurto(o.precoDoPost.declarado)) + ' (loja '
      + esc(brlCurto(o.precoDoPost.calculado)) + ', ' + esc(o.precoDoPost.diferencaPct) + '%)');
  } else if (o.precoDoPost?.aplicado) {
    avisos.push('preço do post ' + esc(brlCurto(o.precoDoPost.declarado)) + ' · loja '
      + esc(brlCurto(o.precoDoPost.calculado)) + ' (' + (o.precoDoPost.diferencaPct > 0 ? '+' : '')
      + esc(o.precoDoPost.diferencaPct) + '%)');
  } else if (o.precoDoPost) {
    avisos.push('post anuncia ' + esc(brlCurto(o.precoDoPost.declarado)) + ', longe da loja ('
      + esc(brlCurto(o.precoDoPost.calculado)) + ') — mantive o da loja'
      + (o.precoDoPost.falha ? ' · falha: ' + esc(o.precoDoPost.falha) : ''));
  }
  if (d.precoDeReferencia) avisos.push('preço veio do texto do grupo, não da loja');
  if (!avisos.length) return '';
  return '⚠️ <b>Atenção</b>\n' + avisos.map(a => (a.startsWith('🛑') ? a : '• ' + a)).join('\n');
}

// Cabecalho compartilhado pelo card e pelas telas de ajuste (preco, cupom...):
// o operador nunca perde de vista QUAL oferta esta editando e para onde ela vai.
function cabecalhoCard(o) {
  return [tituloCard(o), blocoAvisoPreco(o), blocoMonitor(o), blocoPreco(o), blocoTrilha(o), blocoAtencao(o)].filter(Boolean).join('\n\n');
}

// Card que veio de um ALERTA DE PREÇO DE CLIENTE (avisos-preco.js): o cliente
// já recebeu no privado; o card é para decidir se a oferta vai também aos grupos.
function blocoAvisoPreco(o) {
  const a = o.avisoPreco;
  if (!a) return '';
  const motivo = a.tipo === 'alvo' ? 'chegou no preço que o cliente pediu' : 'caiu de preço';
  const linhas = ['🔔 <b>ALERTA DE PREÇO DE CLIENTE</b> — não é oferta capturada nem do monitor',
    '     ' + esc(motivo + (a.clientes > 1 ? ' (' + a.clientes + ' clientes vigiando)' : '')
      + (a.alvo ? ' · alvo ' + brlCurto(a.alvo) : '')),
    '     o cliente já recebeu no privado; aqui é para mandar também aos grupos'];
  if (o.expiraEm) linhas.push('     ⏳ vale até ' + esc(horaCurta(o.expiraEm)));
  return linhas.join('\n');
}

// Card que veio do monitor de precos: o porque da oferta logo abaixo do titulo
// — quanto caiu contra o preco normal (mediana 30d) e se e o menor do trimestre.
function blocoMonitor(o) {
  const m = o.monitor;
  if (!m) return '';
  const pct = m.quedaPct != null ? String(m.quedaPct).replace('.', ',') + '%' : '?';
  const linhas = ['📉 <b>Monitor de preços</b> — queda de <b>' + esc(pct) + '</b> vs mediana 30d'
    + (m.mediana30 != null ? ' (' + esc(brlCurto(m.mediana30)) + ')' : '')];
  const det = [];
  if (m.recorde) det.push('menor preço em 90 dias');
  if (m.via === 'cupom') det.push('queda pelo cupom');
  if (m.nicho) det.push('nicho ' + m.nicho);
  if (det.length) linhas.push('     ' + esc(det.join(' · ')));
  const pv = Number(m.precoVarredura), pa = Number(o.dados?.preco);
  if (m.precoVarredura != null && Number.isFinite(pv) && Number.isFinite(pa) && Math.abs(pv - pa) >= 0.01) {
    linhas.push('     ⚠ preço mudou desde a varredura: ' + esc(brlCurto(pv)) + ' → ' + esc(brlCurto(pa)));
  }
  if (o.expiraEm) linhas.push('     ⏳ vale até ' + esc(horaCurta(o.expiraEm)) + ' · o preço é relido antes de enviar');
  return linhas.join('\n');
}

// sendMessage corta em 4096 (contados DEPOIS de tirar as tags). O card carrega
// duas mensagens — a nossa e a do grupo-fonte —, entao cada uma tem teto
// proprio e a soma com o cabecalho fica com folga abaixo do limite.
const LIMITE_PREVIA   = 2200;
const LIMITE_ORIGINAL = 800;

// Bloco de citacao SEMPRE aberto: o conteudo aparece inteiro, sem toque para
// expandir. A barra lateral do blockquote ja separa visualmente a mensagem do
// cabecalho. O corte e feito no texto CRU, antes de escapar, para nunca partir
// uma entidade (&amp;) ao meio.
// `compacto` tira as linhas em branco: serve ao post original, que e so
// referencia e costuma vir cheio de espacamento do vendedor. A previa do
// WhatsApp mantem os espacos, porque e assim que ela sai no grupo.
function blocoCitacao(rotulo, texto, limite, compacto) {
  let t = String(texto || '').trim();
  if (compacto) t = t.split('\n').filter(l => l.trim()).join('\n');
  if (!t) return '';
  const corte = t.length > limite ? t.slice(0, limite) + '\n[...]' : t;
  return '<b>' + rotulo + '</b>\n<blockquote>' + formatacaoParaHtml(esc(corte)) + '</blockquote>';
}

function corpoCard(o, extra) {
  const origem = o.grupoOrigemNome ? ' · ' + esc(o.grupoOrigemNome) : '';
  return cabecalhoCard(o)
    + '\n\n' + blocoCitacao('📱 Como sai no WhatsApp', o.mensagemFormatada, LIMITE_PREVIA, false)
    + (o.conteudoOriginal ? '\n\n' + blocoCitacao('📥 Post original' + origem, o.conteudoOriginal, LIMITE_ORIGINAL, true) : '')
    + (extra ? '\n\n<b>' + esc(extra) + '</b>' : '');
}

// Decisao no topo e sozinha na linha; ajustes agrupados de tres em tres;
// Descartar longe do Enviar, na ultima linha, para nao sair por toque errado.
function tecladoCard(id) {
  return teclado([
    [['🚀 Enviar agora', 'r:enviar:' + id], ['⚡ Prioridade máxima', 'r:enviarp:' + id]],
    [['💲 Por', 'r:preco:' + id], ['🔖 De', 'r:precode:' + id], ['🏷️ Cupom', 'r:cupom:' + id]],
    [['✏️ Título', 'r:titulo:' + id], ['🔝 Topo', 'r:topo:' + id], ['⚠️ Importante', 'r:importante:' + id]],
    [['🧭 Trilhas', 'r:trilhas:' + id], ['✏️ Texto inteiro', 'r:texto:' + id]],
    [['🔄 Atualizar', 'r:ver:' + id], ['📋 Fila', 'r:fila:0'], ['🗑️ Descartar', 'r:descartar:' + id]],
  ]);
}

// Tela de troca de trilha: um botao por trilha configurada, marcado com o que
// vale hoje (a escolha manual ou, sem ela, o que o automatico entrega). Cada
// toque grava na hora no item da fila e redesenha esta mesma tela, entao da
// para marcar varias em sequencia e voltar ao card no fim.
// callback_data tem teto de 64 bytes: id de trilha comprido vai pela posicao.
function telaTrilhas(o, extra) {
  const r = o.rota || {};
  const todas = Array.isArray(r.todas) ? r.todas : [];
  const marcadas = new Set((r.trilhas || []).filter(t => t.entrega).map(t => t.id));
  const linhas = todas.map((t, i) => {
    let cb = 'r:tri:' + o.id + ':' + t.id;
    if (Buffer.byteLength(cb, 'utf8') > 64) cb = 'r:tri:' + o.id + ':#' + i;
    const rotulo = (marcadas.has(t.id) ? '✅ ' : '⬜ ') + t.nome + ' · ' + t.destinos + ' grupo' + (t.destinos === 1 ? '' : 's');
    return [[rotulo, cb]];
  });
  if (r.manual) linhas.push([['↩️ Voltar ao automático', 'r:triauto:' + o.id]]);
  linhas.push([['✔️ Concluir', 'r:ver:' + o.id]]);
  const texto = cabecalhoCard(o)
    + '\n\n<b>Trilhas desta oferta</b>\nToque para marcar ou desmarcar. Vale só para este item — a configuração da aba Grupos não muda.'
    + (todas.length ? '' : '\n\n⚠️ Nenhuma trilha configurada na aba Grupos.')
    + (extra ? '\n\n<b>' + esc(extra) + '</b>' : '');
  return { texto, teclado: teclado(linhas) };
}

function brlCurto(v) {
  return v == null ? '' : 'R$ ' + Number(v).toFixed(2).replace('.', ',');
}

// Rotulo do botao: o Telegram trunca sem aviso, entao o que importa (id e
// preco) vem antes do titulo.
function rotuloItemFila(i) {
  const nicho = Array.isArray(i.nichos) && i.nichos.length ? '🎯' + i.nichos.join('+') : null;
  const partes = [(i.avisoPreco ? '🔔' : i.monitor ? '📉' : '') + '#' + i.id, brlCurto(i.precoFinal), nicho, String(i.titulo || '').slice(0, 30)];
  return partes.filter(Boolean).join(' · ')
    + (i.falhou ? ' 🛑' : i.aviso ? ' ⚠️' : '') + (i.ajustado ? ' ✏️' : '');
}

async function mostrarFila(chatId, msgId) {
  const r = await apiLocal('GET', '/mkt/fila');
  if (!r.ok) return falarPlano(chatId, '❌ Não consegui ler a fila: ' + (r.erro || r.http), null, msgId);
  const itens = r.itens || [];
  let res;
  if (!itens.length) {
    res = await falarPlano(chatId, '📋 Nenhuma oferta de produto pendente na fila.',
      teclado([[['🔄 Atualizar', 'r:fila:0']]]), msgId);
  } else {
    const linhas = itens.map(i => [[rotuloItemFila(i), 'r:ver:' + i.id]]);
    linhas.push([['🔄 Atualizar', 'r:fila:0']]);
    const cabec = '📋 Ofertas de produto pendentes: ' + r.total
      + (r.total > itens.length ? ' (mostrando as ' + itens.length + ' mais recentes)' : '')
      + '\n📉 = monitor de preços · 🛑 = envio falhou · ⚠️ = exige atenção · ✏️ = já ajustada · 🎯 = sai também em grupo de nicho';
    res = await falarPlano(chatId, cabec, teclado(linhas), msgId);
  }
  const alvo = res?.message_id || msgId;
  if (alvo) msgDaFila.set(String(chatId), alvo);
  return res;
}

// ── LIMPEZA DO CHAT ──────────────────────────────────────────────────────────
// O Telegram nao deixa um bot LER o historico do proprio chat: nao ha como
// perguntar "quais mensagens ainda estao ai". So da para apagar por id. Entao a
// limpeza varre para tras a partir do id da mensagem de confirmacao e manda
// apagar em bloco — o Telegram pula sozinho o que nao existe mais ou nao pode
// apagar (a API so remove mensagem com menos de 48h).
//
// O que escapa da varredura: a lista da fila em uso e os cards de ofertas que
// AINDA estao pendentes. O resto — recibos de enviada/descartada, previews,
// menus, comandos digitados — some.
const LIMPEZA_ALCANCE = 500;   // mensagens para tras
const LIMPEZA_LOTE    = 100;   // teto do deleteMessages

async function limparChat(chatId, msgId, ctx) {
  const r = await apiLocal('GET', '/mkt/fila');
  const pendentes = new Set((r.itens || []).map(i => String(i.id)));

  const preservar = new Set();
  const daFila = msgDaFila.get(String(chatId));
  if (daFila) preservar.add(Number(daFila));
  const daInsercao = msgInsercao.get(String(chatId));
  if (daInsercao) preservar.add(Number(daInsercao));
  for (const [chave, ofertaId] of cardsAbertos) {
    const corte = chave.lastIndexOf(':');
    if (chave.slice(0, corte) !== String(chatId)) continue;
    if (pendentes.has(ofertaId)) preservar.add(Number(chave.slice(corte + 1)));
  }

  const ids = [];
  const piso = Math.max(1, msgId - LIMPEZA_ALCANCE);
  for (let i = msgId; i >= piso; i--) if (!preservar.has(i)) ids.push(i);

  let lotesOk = 0, individual = false;
  for (let i = 0; i < ids.length; i += LIMPEZA_LOTE) {
    const lote = ids.slice(i, i + LIMPEZA_LOTE);
    const d = await tg('deleteMessages', { chat_id: chatId, message_ids: lote });
    if (d.ok) { lotesOk++; continue; }
    // deleteMessages e da Bot API 7.0. Se este servidor falar com uma API mais
    // velha, o um-a-um cobre pelo menos o passado recente, que e o que enche a
    // tela. Sem isso a limpeza falharia inteira e em silencio.
    individual = true;
    for (const id of lote.slice(0, 60)) {
      await tg('deleteMessage', { chat_id: chatId, message_id: id });
    }
    // Um lote a um por vez ja custa 60 chamadas e segura o webhook. O passado
    // recente e o que enche a tela; o resto fica para um segundo /limpar.
    break;
  }

  const nota = preservar.size
    ? '🧹 Chat limpo. Mantive ' + preservar.size + ' mensagem(ns) do que ainda espera decisão.'
    : '🧹 Chat limpo.';
  if (ctx) await ctx.toast(nota);
  // Sem lote nenhum aceito e sem fallback: o silencio pareceria sucesso.
  if (!lotesOk && !individual) {
    return falarPlano(chatId, '⚠️ Não consegui apagar nada. O Telegram só deixa o bot remover mensagens com menos de 48h — as mais antigas precisam do "Limpar histórico" do próprio app.',
      teclado([[['📋 Fila', 'r:fila:0']]]));
  }
  return null;
}

/** Chamado pelo server.js quando uma oferta de produto entra na fila. */
export async function enviarCardRevisaoTelegram(oferta) {
  if (!TOKEN || !ADMINS.size || !dep) return;
  const r = await apiLocal('GET', '/mkt/oferta/' + oferta.id);
  if (!r.ok) { console.warn('[BOT-TSP] Oferta #' + oferta.id + ' sem card: ' + (r.erro || r.http)); return; }
  for (const chatId of ADMINS) {
    try {
      const m = await falarHtml(chatId, corpoCard(r.oferta), tecladoCard(r.oferta.id));
      registrarCard(chatId, m?.message_id, r.oferta.id);
    }
    catch (e) { console.warn('[BOT-TSP] Card #' + oferta.id + ' nao chegou em ' + chatId + ': ' + e.message); }
  }
}

async function aplicarAjuste(chatId, msgId, id, ov) {
  registrarCard(chatId, msgId, id);
  const r = await apiLocal('POST', '/mkt/remontar/' + id, ov);
  if (!r.ok) {
    const atual = await apiLocal('GET', '/mkt/oferta/' + id);
    return falarHtml(chatId,
      atual.ok ? corpoCard(atual.oferta, '❌ ' + (r.erro || 'falha ao remontar')) : esc('❌ ' + (r.erro || 'falha ao remontar')),
      atual.ok ? tecladoCard(id) : null, msgId);
  }
  return falarHtml(chatId, corpoCard(r.oferta, r.aviso ? '⚠️ ' + r.aviso : ''), tecladoCard(id), msgId);
}

async function tratarRevisao(chatId, msgId, partes, ctx) {
  const acao = partes[1];
  const id   = partes[2];

  // Unica acao da familia 'r:' que nao age sobre um item: sai antes da leitura.
  if (acao === 'fila') return mostrarFila(chatId, msgId);

  // Sempre reler antes de agir: o item pode ter sido aprovado no painel web ou
  // varrido pela limpeza da fila desde que o card foi desenhado.
  const rr = await apiLocal('GET', '/mkt/oferta/' + id);
  if (!rr.ok) return encerrarCard(chatId, msgId, '⚠️ #' + id + ' saiu da fila (resolvida em outro lugar ou expirada).', ctx);
  const o = rr.oferta;
  if (o.status !== 'pendente') {
    return encerrarCard(chatId, msgId, reciboCard(o, '✔️ Já resolvida (' + o.status + '):'), ctx);
  }

  if (acao === 'ver') { registrarCard(chatId, msgId, id); return falarHtml(chatId, corpoCard(o), tecladoCard(id), msgId); }

  if (acao === 'enviar' || acao === 'enviarp') {
    const prio = acao === 'enviarp';
    // Tira os botoes ANTES do await: o envio com espacamento entre grupos leva
    // segundos, e um segundo toque duplicaria a mensagem nos grupos.
    await falarHtml(chatId, corpoCard(o, prio ? '⏳ Enviando com prioridade máxima...' : '⏳ Enviando...'), null, msgId);
    // naoEsperar: aprovar cinco seguidas nao pode pendurar cinco requisicoes ate
    // o portao liberar cada uma. Com fila, o servidor confirma na hora e publica
    // depois; o toque em 🔄 Atualizar mostra o desfecho.
    const env = await apiLocal('POST', '/painel/aprovar/' + id, prio ? { naoEsperar: true, prioridade: true } : { naoEsperar: true });
    if (!env.ok) return falarHtml(chatId, corpoCard(o, '❌ Falha no envio: ' + (env.erro || env.http)), tecladoCard(id), msgId);
    if (env.naFila) {
      const min = Math.round((env.esperaSeg || 0) / 60);
      const quando = (env.esperaSeg || 0) < 90 ? 'em instantes' : 'em ~' + min + ' min';
      // Aprovada e aprovada: o card sai do chat mesmo esperando o portao, senao
      // com o ritmo ligado quase nada some — o que torna a limpeza inutil.
      // Quem quiser acompanhar o desfecho abre /fila; deixar um botao para isso
      // devolvia ao chat a linha que a limpeza acabou de tirar.
      return encerrarCard(chatId, msgId,
        reciboCard(o, (prio ? '⚡ ' : '') + '🕒 Na fila de publicação (' + env.posicao + 'º, sai ' + quando + '):'), ctx);
    }
    return encerrarCard(chatId, msgId, reciboCard(o, (prio ? '⚡ ' : '') + '✅ Enviada em ' + (env.enviados ?? '?') + ' grupo(s):'), ctx);
  }

  if (acao === 'descartar') {
    // Card do monitor: antes de descartar, pergunta se o monitor deve aprender
    // (nunca mais este produto / evitar a loja) — e a curadoria que aprende.
    const como = partes[3] || '';
    if (o.origem === 'monitor-precos' && !como) {
      return falarHtml(chatId, cabecalhoCard(o) + '\n\n<b>Descartar?</b> Escolha se o monitor deve aprender com isso.',
        teclado([
          [['🙅 Só desta vez', 'r:descartar:' + id + ':so']],
          [['🚫 Nunca mais este produto', 'r:descartar:' + id + ':produto']],
          [['🏪 Evitar esta loja', 'r:descartar:' + id + ':loja']],
          [['⬅️ Voltar', 'r:ver:' + id]],
        ]), msgId);
    }
    const aprende = como === 'produto' || como === 'loja';
    const d = await apiLocal('POST', '/painel/rejeitar/' + id,
      aprende ? { aprender: como, motivo: 'descartado no card do bot (' + como + ')' } : {});
    // Falha mantem o card COM botoes: sem eles o item segue pendente na fila e
    // o operador fica sem forma de tentar de novo pelo celular.
    if (!d.ok) return falarHtml(chatId, corpoCard(o, '❌ Falha ao descartar: ' + (d.erro || d.http)), tecladoCard(id), msgId);
    const nota = como === 'produto' ? ' (monitor não sugere mais este produto)'
      : como === 'loja' ? ' (monitor passa a evitar a loja)' : '';
    return encerrarCard(chatId, msgId, reciboCard(o, '🗑️ Descartada' + nota + ':'), ctx);
  }

  // Editar o texto inteiro, como a caixa "Mensagem formatada" da aba Aprovar do
  // site. Vale o que for digitado; um ajuste de Por/De/Cupom depois remonta.
  if (acao === 'texto') {
    const s = abrir(chatId, 'revisao');
    s.passo = 'texto'; s.ofertaId = id; s.msgId = msgId;
    return falarHtml(chatId, cabecalhoCard(o) + '\n\n'
      + esc('Mande o TEXTO INTEIRO da mensagem, do jeito que deve sair no WhatsApp (*negrito*, _itálico_). Não apague o link.'),
      teclado([[['⬅️ Voltar', 'r:ver:' + id]]]), msgId);
  }

  if (acao === 'preco' || acao === 'precode' || acao === 'titulo' || acao === 'topo' || acao === 'importante') {
    const s = abrir(chatId, 'revisao');
    s.passo = acao; s.ofertaId = id; s.msgId = msgId;
    // O valor atual vai junto da pergunta: sem ele o operador digita no escuro
    // e nao percebe que ja estava certo.
    const d = o.dados || {};
    const pergunta = acao === 'preco'
        ? 'Digite o PREÇO POR — o valor com desconto, o que o cliente paga.\nHoje: ' + (brlCurto(d.preco) || 'sem preço') + '\n(só o número, ex: 149,90)'
      : acao === 'precode'
        ? 'Digite o PREÇO DE — o valor cheio, que sai riscado.\nHoje: ' + (brlCurto(d.precoDe) || 'sem preço de') + '\n(só o número, ex: 249,90)'
      : acao === 'titulo' ? 'Digite o novo TÍTULO do produto.'
      : acao === 'importante'
        ? 'Toque num texto pronto ou digite o texto da linha IMPORTANTE.\nHoje: ' + ((d.importante || '').trim() || 'vazia (a linha não sai)')
          + '\n\nProntos:\n' + listaImportantesProntos()
                          : 'Digite a MENSAGEM DE TOPO (a chamada que abre a oferta).';
    const linhas = [];
    if (acao === 'topo')    linhas.push([['Sem topo', 'r:semtopo:' + id]]);
    if (acao === 'importante') {
      linhas.push(...linhasImportantesProntos(d.importante, 'r:impp:' + id + ':'));
      linhas.push([['Sem importante', 'r:semimport:' + id]]);
    }
    if (acao === 'precode') linhas.push([['Sem preço de', 'r:sempde:' + id]]);
    linhas.push([['⬅️ Voltar', 'r:ver:' + id]]);
    return falarHtml(chatId, cabecalhoCard(o) + '\n\n' + esc(pergunta), teclado(linhas), msgId);
  }

  if (acao === 'trilhas') {
    registrarCard(chatId, msgId, id);
    const t = telaTrilhas(o);
    return falarHtml(chatId, t.texto, t.teclado, msgId);
  }

  if (acao === 'tri' || acao === 'triauto') {
    registrarCard(chatId, msgId, id);
    let corpo;
    if (acao === 'triauto') corpo = { automatico: true };
    else {
      let alvo = partes.slice(3).join(':');
      if (alvo.startsWith('#')) alvo = (o.rota?.todas || [])[Number(alvo.slice(1))]?.id || '';
      corpo = { alternar: alvo };
    }
    const tr = await apiLocal('POST', '/mkt/trilhas/' + id, corpo);
    if (!tr.ok) {
      const t = telaTrilhas(o, (tr.vazia ? '⚠️ ' : '❌ ') + (tr.erro || 'falha ao trocar a trilha'));
      return falarHtml(chatId, t.texto, t.teclado, msgId);
    }
    // Voltar ao automatico devolve o card; marcar/desmarcar fica na tela.
    if (acao === 'triauto') return falarHtml(chatId, corpoCard(tr.oferta, '↩️ Trilhas de volta ao automático'), tecladoCard(id), msgId);
    const t = telaTrilhas(tr.oferta);
    return falarHtml(chatId, t.texto, t.teclado, msgId);
  }

  if (acao === 'semtopo') {
    sessoes.delete(String(chatId));
    return aplicarAjuste(chatId, msgId, id, { gatilho: '' });
  }

  if (acao === 'semimport') {
    sessoes.delete(String(chatId));
    return aplicarAjuste(chatId, msgId, id, { importante: '' });
  }

  if (acao === 'impp') {
    const pronto = IMPORTANTES_PRONTOS[Number(partes[3])];
    if (!pronto) return falarHtml(chatId, corpoCard(o, '⚠️ Texto pronto não encontrado — digite ou escolha de novo.'), tecladoCard(id), msgId);
    sessoes.delete(String(chatId));
    return aplicarAjuste(chatId, msgId, id, { importante: pronto.texto });
  }

  if (acao === 'sempde') {
    sessoes.delete(String(chatId));
    return aplicarAjuste(chatId, msgId, id, { precoDe: '' });
  }

  if (acao === 'cupom') {
    const cupons = rr.cupons || [];
    const atual  = o.dados?.cupom?.codigo || '';
    // Mesmo corte da previa por link: viram botao os de maior desconto, e o
    // resumo conta a lista INTEIRA. Quem fica de fora — inclusive o cupom que
    // nao abate ESTE preco, que a ordenacao joga para o fim — segue alcancavel
    // por "Digitar codigo", entao nenhum cupom da base fica inacessivel aqui.
    const daBase = cupons.slice(0, MAX_BOTOES_CUPOM);
    const linhas = daBase.length ? linhasDeCupons(daBase, atual, 'r:cup:' + id + ':') : [];
    linhas.push([['🔎 Digitar código', 'r:cupdig:' + id]]);
    linhas.push([['🚫 Sem cupom', 'r:cup:' + id + ':'], ['⬅️ Voltar', 'r:ver:' + id]]);
    return falarHtml(chatId, cabecalhoCard(o) + '\n\n' + formatacaoParaHtml(esc(resumoCupons(cupons, daBase.length))),
      teclado(linhas), msgId);
  }

  if (acao === 'cupdig') {
    const s = abrir(chatId, 'revisao');
    s.passo = 'cupomcodigo'; s.ofertaId = id; s.msgId = msgId;
    return falarHtml(chatId, cabecalhoCard(o)
      + '\n\nDigite o <b>CÓDIGO</b> do cupom.\nHoje: ' + esc((o.dados?.cupom?.codigo || '').trim() || 'sem cupom')
      + '\n(vale qualquer cupom da base, inclusive os que não abatem este preço — o aviso aparece na remontagem)',
      teclado([[['⬅️ Voltar', 'r:cupom:' + id]]]), msgId);
  }

  if (acao === 'cup') {
    // Codigo com ':' e improvavel, mas o join evita truncar em silencio.
    return aplicarAjuste(chatId, msgId, id, { cupom: partes.slice(3).join(':') });
  }
}

// ── STATUS PARA O TELEGRAM ───────────────────────────────────────────────────
// Le o retrato injetado por dep.status() e monta uma mensagem curta e legivel
// para o operador conferir a saude do servidor do celular, sem abrir /status.
function formatarStatusBot(st) {
  st = st || {};
  const wa = st.conectado ? '🟢 conectado'
    : (st.logout ? '🔴 logout — precisa parear' : '🔴 desconectado');
  const surdez = (st.surdezEstado && st.surdezEstado !== 'ok') ? ('⚠️ ' + st.surdezEstado) : '🟢 ok';
  const tg = st.telegramConectado ? '🟢' : '🔴';
  const partes = [
    '*TSP — status do servidor* 📟',
    '',
    'WhatsApp: ' + wa,
    'Inbound: ' + surdez + (st.minSemUpsert != null ? (' (última msg há ' + st.minSemUpsert + ' min)') : ''),
    'Telegram: ' + tg,
    'Entregas hoje: ' + (st.publicacoesHoje != null ? st.publicacoesHoje : '?') + ' msg em grupos'
      + (st.despachosHoje != null ? (' · ' + st.despachosHoje + ' despacho(s)') : ''),
    'Fila: ' + (st.filaTotal != null ? st.filaTotal : '?') + ' item(ns)'
      + (st.filaPendentes != null ? (' — ' + st.filaPendentes + ' pendente(s)') : ''),
    (st.logout && st.logoutMin != null) ? ('⚠️ Logout há ' + st.logoutMin + ' min — /pair ou /qr') : null,
    'Uptime: ' + (st.uptimeMin != null ? (st.uptimeMin + ' min') : '?'),
    '',
    '_Comandos:_ /reconectar · /pair · /menu',
  ].filter(Boolean);
  return partes.join('\n');
}

// ── INSERCAO ASSISTIDA DE CUPONS NO ML (/inserir) ────────────────────────────
// O servidor nao insere mais cupom na conta do Mercado Livre: a insercao
// automatizada a partir do Railway rendeu restricao antifraude no input-code.
// Todo cupom do ML que entra na base sem confirmacao na conta cai nesta lista;
// o operador copia o codigo (toque no <code>), insere pelo proprio celular e
// marca o desfecho. Nada aqui chama o ML.
//
// A lista e UMA mensagem por chat. Captura nova agrupa por 20s e reenvia a
// lista no fim do chat (apagando a anterior), para notificar sem empilhar.
const URL_CUPONS_ML = 'https://www.mercadolivre.com.br/cupons';
const MAX_INSERCAO = 15;
const AVISO_INSERCAO_MS = 20 * 1000;
const RITMO_JANELA_MS = 60 * 60 * 1000;
const RITMO_ALERTA = 10;           // insercoes marcadas na ultima hora

const msgInsercao = new Map();     // chatId -> message_id da lista
const _insercoesMarcadas = [];     // timestamps de "inseri" (memoria; so p/ ritmo)
let _timerInsercao = null;

function ehCupomMl(r) { return /mercado\s*livre/i.test(String(r && r.loja || '')); }

function pendentesInsercaoMl() {
  if (!dep || !dep.listarCuponsBase) return [];
  return dep.listarCuponsBase()
    .filter(r => ehCupomMl(r) && r.codigo && r.ativo !== false
      // So o que da para digitar em "Inserir codigo": card sem codigo ("30% OFF em X") fica fora.
      && /^[A-Za-z0-9._-]{2,40}$/.test(String(r.codigo)) && r.confirmadoNoMl !== true
      // null = nunca decidido; manual/conferir = devolvido pela fila automatica
      // (teto, disjuntor ou resposta ambigua). fila_auto fica fora: a automacao cuida.
      && (!r.insercaoMl || r.insercaoMl === 'manual' || r.insercaoMl === 'conferir'))
    // Quem vence primeiro vem primeiro.
    .sort((a, b) => (Date.parse(a.validadeAte) || 0) - (Date.parse(b.validadeAte) || 0));
}

function insercoesUltimaHora() {
  const corte = Date.now() - RITMO_JANELA_MS;
  while (_insercoesMarcadas.length && _insercoesMarcadas[0] < corte) _insercoesMarcadas.shift();
  return _insercoesMarcadas.length;
}

function linhaInsercao(r, i) {
  const partes = [valorCupomTxt(r)];
  if (r.minimo != null) partes.push('mín ' + brlCurto(r.minimo));
  if (r.limite != null) partes.push('teto ' + brlCurto(r.limite));
  if (r.maximo != null) partes.push('produtos até ' + brlCurto(r.maximo));
  const capt = horaCurta(r.capturadoEm);
  return (i + 1) + '. <code>' + esc(r.codigo) + '</code>' + (r.restrito ? ' 🎯' : '')
    + (r.insercaoMl === 'conferir' ? ' 👀 resposta ambígua na automática' : '') + '\n'
    + '    ' + esc(partes.join(' · ')) + (capt ? ' · capturado ' + esc(capt) : '');
}

async function mostrarInsercao(chatId, msgId) {
  let todos;
  try { todos = pendentesInsercaoMl(); }
  catch (e) { return falarPlano(chatId, '❌ Não consegui ler a base de cupons: ' + e.message, null, msgId); }

  const abrirMl = [{ text: '🛒 Abrir cupons do ML', url: URL_CUPONS_ML }];
  const atualizar = [{ text: '🔄 Atualizar', callback_data: 'm:lista' },
                     { text: '🤖 Automática', callback_data: 'm:auto' }];
  const auto = linhaAutoResumo();
  let html, kb;

  if (!todos.length) {
    html = '✅ <b>Nenhum cupom do Mercado Livre esperando inserção.</b>' + auto;
    kb = { inline_keyboard: [atualizar] };
  } else {
    const mostrados = todos.slice(0, MAX_INSERCAO);
    const ritmo = insercoesUltimaHora();
    html = '➕ <b>Cupons para inserir no Mercado Livre</b> (' + todos.length + ')\n\n'
      + mostrados.map(linhaInsercao).join('\n\n')
      + (todos.length > mostrados.length ? '\n\n<i>+' + (todos.length - mostrados.length) + ' na sequência — aparecem conforme você resolve estes.</i>' : '')
      + '\n\nToque no código para copiar e cole em <b>Inserir código</b>.'
      + '\n✅ inseri · 🗑 vencido/esgotado (desativa) · ⏭ pular (sai da lista, segue ativo)'
      + '\n<i>Deu erro de conta ao inserir? Não marque nada e pare de inserir por 24–48h.</i>'
      + (ritmo >= RITMO_ALERTA ? '\n\n⚠️ ' + ritmo + ' inserções marcadas na última hora — espace as próximas.' : '')
      + auto;
    kb = { inline_keyboard: [
      abrirMl,
      ...mostrados.map(r => [
        { text: '✅ ' + r.codigo, callback_data: ('m:ok:' + r.chave).slice(0, 64) },
        { text: '🗑', callback_data: ('m:venc:' + r.chave).slice(0, 64) },
        { text: '⏭', callback_data: ('m:pular:' + r.chave).slice(0, 64) },
      ]),
      atualizar,
    ]};
  }

  const res = await falarHtml(chatId, html, kb, msgId);
  const alvo = res?.message_id || msgId;
  if (alvo) msgInsercao.set(String(chatId), alvo);
  return res;
}

// ── INSERCAO AUTOMATICA (fila espacada — insercao-ml-auto.js) ────────────────
function estadoAuto() {
  try { return dep && dep.insercaoAuto ? dep.insercaoAuto.estado() : null; }
  catch (e) { return null; }
}

/** Linha curta no rodape do /inserir sobre a fila automatica. */
function linhaAutoResumo() {
  const e = estadoAuto();
  if (!e || !e.ligada) return '';
  if (e.disjuntor) return '\n\n🛑 <b>Extensão desligada</b> — ' + esc(e.disjuntor.motivo) + ' (/autoinserir)';
  if (e.verificacao) return '\n\n⏸️ <b>Extensão em pausa</b> — o ML pediu verificação (captcha); ' + e.naFila.length + ' na fila, volta sozinha quando resolver';
  return '\n\n🧩 Extensão: ' + e.naFila.length + ' na fila · hoje ' + e.feitasHoje + '/' + e.tetoDia
    + (e.extensaoPresente ? '' : ' · <b>Chrome sem contato</b>')
    + (e.naFila.length && e.proximaEm ? ' · próxima visita ~' + e.proximaHora : '');
}

async function mostrarAuto(chatId, msgId) {
  const e = estadoAuto();
  const voltar = [{ text: '➕ Lista manual', callback_data: 'm:lista' },
                  { text: '🔄 Atualizar', callback_data: 'm:auto' }];
  if (!e) return falarHtml(chatId, '❌ Inserção automática indisponível neste servidor.', { inline_keyboard: [voltar] }, msgId);
  if (!e.ligada) {
    return falarHtml(chatId, '⚪ <b>Inserção automática desligada</b>\n\n'
      + 'Para ligar: variáveis <code>CUPONS_ML_INSERCAO_AUTO=1</code> e <code>CUPONS_ML_EXTENSAO_TOKEN</code> no Railway, '
      + 'e o mesmo token na extensão Captura Tica.',
      { inline_keyboard: [voltar] }, msgId);
  }
  const partes = [];
  partes.push(e.disjuntor
    ? '🛑 <b>Inserção automática DESLIGADA</b>\nMotivo: ' + esc(e.disjuntor.motivo)
      + (e.disjuntor.codigo ? ' (' + esc(e.disjuntor.codigo) + ')' : '')
      + '\nDesde: ' + esc(horaCurta(e.disjuntor.em) || e.disjuntor.em)
    // 11/12/2026: captcha do ML = pausa com fila guardada, volta sozinha.
    : e.verificacao
    ? '⏸️ <b>Inserção em pausa — o ML pediu verificação (captcha)</b>\nDesde: ' + esc(horaCurta(e.verificacao.em) || '?')
      + '\nResolva em mercadolivre.com.br/cupons no Chrome da extensão. A fila fica guardada e a inserção volta sozinha'
      + (e.verificacao.proximoTesteEm > Date.now() ? ' (próximo teste ~' + esc(horaCurta(e.verificacao.proximoTesteEm) || '?') + ')' : '') + '.'
    : '🧩 <b>Inserção pela extensão ativa</b>' + (e.folgaHoje ? ' — hoje é dia de folga' : ''));
  partes.push('Hoje: <b>' + e.feitasHoje + '</b> (trava ' + e.tetoDia + ') · agrupa ' + (e.agruparMin ?? 10) + ' min e insere a fila inteira · janela ' + e.janela[0] + 'h–' + e.janela[1] + 'h'
    + (e.dentroDaJanela ? '' : ' (fora agora)'));
  partes.push(e.extensaoConfigurada
    ? (e.extensaoPresente ? '🟢 Chrome com a extensão: em contato' + (e.extensaoContatoMin ? ' (há ' + e.extensaoContatoMin + ' min)' : '')
                          : '🔴 Chrome sem contato' + (e.extensaoContatoMin != null ? ' há ' + e.extensaoContatoMin + ' min' : ' — nunca conectou') + ' — abra o Chrome com a Captura Tica ligada')
    : '⚠️ <code>CUPONS_ML_EXTENSAO_TOKEN</code> não configurado no Railway');
  if (!e.disjuntor) {
    partes.push('Na fila: <b>' + e.naFila.length + '</b>' + (e.naFila.length ? ' — ' + e.naFila.slice(0, 8).map(c => '<code>' + esc(c) + '</code>').join(', ') : '')
      + (e.emVisita.length ? '\nNa aba do ML agora: ' + e.emVisita.map(c => '<code>' + esc(c) + '</code>').join(', ') : '')
      + (e.proximaEm && e.proximaEm > Date.now() ? '\nPróxima visita: ~' + e.proximaHora : ''));
  }
  if (e.ultimos && e.ultimos.length) {
    partes.push('<b>Últimas</b>\n' + e.ultimos.slice(0, 8).map(x => x.rotulo + ' <code>' + esc(x.codigo) + '</code>').join('\n'));
  }
  const acoes = e.disjuntor
    ? [{ text: '▶️ Religar', callback_data: 'm:auto:religar' }]
    : [{ text: '⏸ Pausar', callback_data: 'm:auto:pausar' }];
  if (e.disjuntor) partes.push('<i>Se foi bloqueio de conta, espere 24–48h antes de religar.</i>');
  return falarHtml(chatId, partes.join('\n\n'), { inline_keyboard: [acoes, voltar] }, msgId);
}

async function tratarAuto(chatId, msgId, acao, ctx) {
  const api = dep && dep.insercaoAuto;
  if (api && acao === 'religar') {
    const r = await api.religar();
    if (ctx) await ctx.toast(r.ok ? '▶️ Religada' + (r.adotados ? ' — ' + r.adotados + ' cupom(ns) da lista manual entraram na fila.' : '.') : '❌ ' + r.erro);
  } else if (api && acao === 'pausar') {
    const r = await api.pausar();
    if (ctx) await ctx.toast('⏸ Pausada' + (r.devolvidos ? ' — ' + r.devolvidos + ' cupom(ns) voltaram para a lista manual.' : '.'));
  }
  return mostrarAuto(chatId, msgId);
}

async function tratarInsercao(chatId, msgId, data, ctx) {
  const ma = /^m:auto(?::(religar|pausar))?$/.exec(data);
  if (ma) return tratarAuto(chatId, msgId, ma[1], ctx);
  const m = /^m:(ok|venc|pular|lista)(?::(.+))?$/.exec(data);
  if (!m) return;
  const [, acao, chave] = m;
  if (acao === 'lista') return mostrarInsercao(chatId, msgId);

  // Chave com mais de 64 bytes chega truncada no callback; casa por prefixo.
  const reg = (dep.listarCuponsBase() || []).find(r => r.chave === chave)
    || (chave && chave.length >= 50 ? (dep.listarCuponsBase() || []).find(r => String(r.chave).startsWith(chave)) : null);
  if (!reg) {
    if (ctx) await ctx.toast('Esse cupom não está mais na base.');
    return mostrarInsercao(chatId, msgId);
  }

  let nota;
  try {
    if (acao === 'ok') {
      dep.atualizarCupomBase(reg.chave, { confirmadoNoMl: true, insercaoMl: 'inserido' });
      _insercoesMarcadas.push(Date.now());
      const ritmo = insercoesUltimaHora();
      nota = '✅ ' + reg.codigo + ' marcado como inserido.'
        + (ritmo >= RITMO_ALERTA ? ' ⚠️ ' + ritmo + ' na última hora — espace as próximas.' : '');
    } else if (acao === 'venc') {
      const campos = { ativo: false, insercaoMl: 'recusado' };
      if (!reg.observacao) campos.observacao = 'Não entrou no ML (vencido/esgotado) — marcado no bot';
      dep.atualizarCupomBase(reg.chave, campos);
      nota = '🗑 ' + reg.codigo + ' desativado — não entra mais nas ofertas.';
    } else {
      dep.atualizarCupomBase(reg.chave, { insercaoMl: 'ignorado' });
      nota = '⏭ ' + reg.codigo + ' saiu da lista (continua ativo na base).';
    }
  } catch (e) {
    nota = '❌ ' + reg.codigo + ': ' + e.message;
  }
  if (ctx) await ctx.toast(nota);
  return mostrarInsercao(chatId, msgId);
}

/**
 * Chamado pelo server.js quando um cupom do ML entra na base sem confirmacao
 * na conta. Agrupa capturas proximas (lote do Telegram) numa unica notificacao.
 */
export function avisarInsercaoMlTelegram() {
  if (!TOKEN || !ADMINS.size || !dep || !dep.listarCuponsBase) return;
  if (_timerInsercao) return;
  _timerInsercao = setTimeout(async () => {
    _timerInsercao = null;
    for (const chatId of ADMINS) {
      try {
        // Lista nova no fim do chat (com notificacao); a anterior sai para nao
        // haver duas listas com estados diferentes.
        const anterior = msgInsercao.get(String(chatId));
        if (anterior) {
          await tg('deleteMessage', { chat_id: chatId, message_id: anterior });
          msgInsercao.delete(String(chatId));
        }
        if (!pendentesInsercaoMl().length) continue;
        await mostrarInsercao(chatId);
      } catch (e) { console.warn('[BOT-TSP] Aviso de insercao ML para ' + chatId + ' falhou:', e.message); }
    }
  }, AVISO_INSERCAO_MS);
  _timerInsercao.unref?.();
}

// ── ROTEADOR ─────────────────────────────────────────────────────────────────
function autorizado(chatId) {
  return ADMINS.size === 0 ? false : ADMINS.has(String(chatId));
}

const MENU = '*TSP — criação rápida* 🤖\n\nO que você quer criar?';
const MENU_KB = () => teclado([
  [['🏷️ Cupom', 'a:novo:cupom'], ['🛍️ Oferta', 'a:novo:oferta']],
  [['📢 Mensagem livre', 'a:novo:msg']],
  [['📋 Fila de aprovação', 'r:fila:0']],
  [['➕ Inserir cupons no ML', 'm:lista']],
]);

async function tratarTexto(chatId, texto, msgEntrada) {
  const t = texto.trim();

  if (/^\/(start|menu)/i.test(t)) { sessoes.delete(String(chatId)); return falar(chatId, MENU, MENU_KB()); }
  if (/^\/cancelar/i.test(t))     { sessoes.delete(String(chatId)); return falar(chatId, 'Cancelado.', MENU_KB()); }
  if (/^\/cupom/i.test(t))  { const s = abrir(chatId, 'cupom');  s.passo = 'loja'; return pedirPassoCupom(chatId, s); }
  if (/^\/oferta/i.test(t)) { const s = abrir(chatId, 'oferta'); s.passo = 'link';
    return falar(chatId, '*Nova oferta* 🛍️\n\nMande o *link do produto* (Amazon, Mercado Livre, Shopee ou Magalu).',
      teclado([[['❌ Cancelar', 'a:cancelar']]])); }
  if (/^\/msg/i.test(t))    return abrirLivre(chatId);

  if (/^\/fila/i.test(t)) { sessoes.delete(String(chatId)); return mostrarFila(chatId); }
  if (/^\/inserir/i.test(t)) { sessoes.delete(String(chatId)); return mostrarInsercao(chatId); }
  if (/^\/autoinserir/i.test(t)) { sessoes.delete(String(chatId)); return mostrarAuto(chatId); }

  if (/^\/limpar/i.test(t)) {
    sessoes.delete(String(chatId));
    return falar(chatId,
      '*Limpar a conversa?* 🧹\n\nApaga as mensagens já resolvidas — recibos, prévias, menus e comandos.\n\n'
      + 'Os cards de ofertas que ainda esperam decisão ficam. Se algum sumir, ele volta em */fila* — nada sai da fila do servidor.\n\n'
      + '_O Telegram só deixa apagar mensagem com menos de 48h._',
      teclado([[['🧹 Limpar', 'a:limpar:go'], ['❌ Cancelar', 'a:cancelar']]]));
  }

  if (/^\/status/i.test(t)) {
    const st = (dep && dep.status) ? dep.status() : {};
    return falar(chatId, formatarStatusBot(st));
  }
  if (/^\/reconectar/i.test(t)) {
    return falar(chatId,
      '🔄 *Reconectar WhatsApp?*\n\nIsso derruba e reabre o socket. A captura para por alguns segundos e volta sozinha.',
      teclado([[['✅ Confirmar', 'a:reconectar:go'], ['❌ Cancelar', 'a:cancelar']]]));
  }

  const s = sessao(chatId);
  if (!s) return falar(chatId, MENU, MENU_KB());

  // Data/hora do "📅 Agendar" (cupom, oferta e mensagem livre).
  if (s.passo === 'agendar' && ['cupom', 'oferta', 'msg'].includes(s.fluxo)) {
    const iso = lerDataHoraSP(t);
    if (!iso) return falar(chatId, 'Não entendi a data. Mande assim: `14:30` (hoje) ou `25/11 14:30`.');
    if (Date.parse(iso) < Date.now() - 60000) return falar(chatId, 'Esse horário já passou. Mande um horário futuro.');
    s.dados.agendarEm = iso;
    s.dados.quando = 'agendar';
    s.passo = s.passoAntes || null;
    await apagarEntrada(chatId, msgEntrada);
    return telaFinal(chatId, s, s.fluxo === 'msg' ? s.msgId : s.cardId);
  }

  // ── entrada de texto por passo ──
  if (s.fluxo === 'revisao') {
    let ov = null;
    if (s.passo === 'preco') {
      const v = num(t);
      if (v === null || v <= 0) return falar(chatId, 'Preço inválido. Digite só o número (ex: `149,90`).');
      ov = { preco: v };
    } else if (s.passo === 'precode') {
      const v = num(t);
      if (v === null || v < 0) return falar(chatId, 'Preço inválido. Digite só o número (ex: `249,90`) ou toque em *Sem preço de*.');
      ov = { precoDe: v };
    } else if (s.passo === 'texto') {
      const { ofertaId, msgId } = s;
      sessoes.delete(String(chatId));
      const r = await apiLocal('POST', '/mkt/texto/' + ofertaId, { mensagem: t });
      await apagarEntrada(chatId, msgEntrada);
      if (!r.ok) {
        const atual = await apiLocal('GET', '/mkt/oferta/' + ofertaId);
        return falarHtml(chatId, atual.ok ? corpoCard(atual.oferta, '❌ ' + (r.erro || 'falha ao gravar o texto')) : esc('❌ ' + (r.erro || 'falha')),
          atual.ok ? tecladoCard(ofertaId) : null, msgId);
      }
      registrarCard(chatId, msgId, ofertaId);
      return falarHtml(chatId, corpoCard(r.oferta, '✏️ Texto atualizado'), tecladoCard(ofertaId), msgId);
    } else if (s.passo === 'titulo') ov = { titulo: t };
    else if (s.passo === 'topo')     ov = { gatilho: t };
    else if (s.passo === 'importante') ov = { importante: t };
    else if (s.passo === 'cupomcodigo') {
      // Validacao de existencia/vigencia fica no /mkt/remontar, que devolve
      // aviso para codigo fora da base, vencido ou que nao abate este preco.
      // Aqui so barra o que nem parece codigo. Mesma regra da previa por link.
      const cod = t.trim().toUpperCase().replace(/\s+/g, '');
      if (!/^[A-Z0-9._-]{2,40}$/.test(cod)) {
        return falar(chatId, 'Código inválido. Mande só o código, sem espaços (ex: `DESCONTAO`).');
      }
      ov = { cupom: cod };
    }
    if (!ov) return;
    const { ofertaId, msgId } = s;
    sessoes.delete(String(chatId));
    // Antes de remontar: o remontar leva alguns segundos e a bolha ficaria na
    // tela todo esse tempo. Valor recusado acima nao chega aqui — ali a bolha
    // fica de proposito, ao lado do aviso de invalido.
    await apagarEntrada(chatId, msgEntrada);
    return aplicarAjuste(chatId, msgId, ofertaId, ov);
  }

  if (s.fluxo === 'msg') return textoLivre(chatId, s, t, msgEntrada);

  if (s.fluxo === 'oferta') {
    if (s.passo === 'link') {
      if (!/^https?:\/\//i.test(t)) return falar(chatId, 'Isso não parece um link. Mande a URL do produto.');
      s.dados.link = t;
      await falar(chatId, '⏳ Lendo o produto...');
      return previewOferta(chatId, s);
    }
    // Codigo na mao: a validacao fica no /mkt/montar, que ja devolve avisoCupom
    // para codigo fora da base, vencido ou que nao abate este preco. A previa
    // mostra o aviso e o operador decide — mesma regra dos botoes.
    if (s.passo === 'importante') {
      s.dados.importante = t;
      await falar(chatId, '⏳ Remontando a oferta...');
      return previewOferta(chatId, s);
    }
    if (s.passo === 'cupomcodigo') {
      const cod = t.trim().toUpperCase().replace(/\s+/g, '');
      if (!/^[A-Z0-9._-]{2,40}$/.test(cod)) {
        return falar(chatId, 'Código inválido. Mande só o código, sem espaços (ex: `MELIMAISPOSDD`).');
      }
      s.dados.codigoCupom = cod;
      delete s.dados.cupomManual;
      await falar(chatId, '⏳ Remontando a oferta...');
      return previewOferta(chatId, s);
    }
    if (s.passo === 'cupomvalor') {
      const v = num(t);
      if (v === null || v <= 0) return falar(chatId, 'Valor inválido. Digite só o número (ex: `10`).');
      s.dados.cupomManual = { codigo: s.dados.codigoCupom, tipo: s.dados.cupomTipoPend || 'pct', valor: v };
      await apagarEntrada(chatId, msgEntrada);
      await falar(chatId, '⏳ Remontando a oferta...', null, s.cardId);
      return previewOferta(chatId, s, s.cardId);
    }
    if (String(s.passo || '').startsWith('ocampo:')) {
      const k = s.passo.slice(7);
      if (k === 'preco' || k === 'precoDe') {
        const v = num(t);
        if (v === null || v <= 0) return falar(chatId, 'Valor inválido. Digite só o número (ex: `199,90`).');
        s.dados[k] = v;
      } else s.dados[k] = t.replace(/\s+/g, ' ').trim();
      await apagarEntrada(chatId, msgEntrada);
      await falar(chatId, '⏳ Remontando a oferta...', null, s.cardId);
      return previewOferta(chatId, s, s.cardId);
    }
  }

  if (s.fluxo === 'cupom' && (s.passo === 'cplink' || s.passo === 'cimp')) {
    if (s.passo === 'cplink') {
      if (!/^https?:\/\/\S+$/i.test(t.trim())) return falar(chatId, 'Isso não parece um link. Mande a URL completa (https://...).');
      s.dados.linkResgate = t.trim();
    } else s.dados.importante = t.replace(/\s+/g, ' ').trim();
    s.passo = 'preview';
    await apagarEntrada(chatId, msgEntrada);
    return previewCupom(chatId, s);
  }

  if (s.fluxo === 'cupom') {
    switch (s.passo) {
      case 'loja':   s.dados.loja = t; break;
      case 'codigo': s.dados.codigo = t.toUpperCase(); break;
      case 'valor': {
        const v = num(t);
        if (v === null || v <= 0) return falar(chatId, 'Valor inválido. Digite só o número (ex: `15`).');
        s.dados.valor = v; break;
      }
      case 'minimo': { const v = num(t); if (v === null) return falar(chatId, 'Valor inválido.'); s.dados.minimo = v; break; }
      case 'limite': { const v = num(t); if (v === null) return falar(chatId, 'Valor inválido.'); s.dados.limite = v; break; }
      case 'maximo': { const v = num(t); if (v === null) return falar(chatId, 'Valor inválido.'); s.dados.maximo = v; break; }
      case 'gatilho': s.dados.gatilho = t; break;
      default: return;
    }
    s.passo = proximoPassoCupom(s);
    return pedirPassoCupom(chatId, s);
  }
}

async function tratarBotao(chatId, msgId, data, ctx) {
  const partes = data.split(':');
  // Revisao de oferta da fila: ancorada no id do item, nao na sessao — o card
  // continua funcionando depois de um redeploy ou dias depois.
  if (partes[0] === 'r') return tratarRevisao(chatId, msgId, partes, ctx);
  // Lista de insercao no ML: ancorada na chave do cupom, sem sessao.
  if (partes[0] === 'm') return tratarInsercao(chatId, msgId, data, ctx);

  const s = sessao(chatId);
  const [ns, chave, valor] = partes;

  if (ns === 'e') { if (s) s.cardId = msgId; return tratarBotaoEnvio(chatId, msgId, s, partes); }
  if (ns === 'l') return tratarBotaoLivre(chatId, msgId, s, partes);

  if (ns === 'a') {
    if (chave === 'novo') {
      const s2 = abrir(chatId, valor);
      if (valor === 'cupom')  { s2.passo = 'loja'; return pedirPassoCupom(chatId, s2, msgId); }
      if (valor === 'oferta') { s2.passo = 'link'; return falar(chatId, '*Nova oferta* 🛍️\n\nMande o *link do produto*.', teclado([[['❌ Cancelar', 'a:cancelar']]]), msgId); }
      return abrirLivre(chatId, msgId);
    }
    if (chave === 'cancelar') { sessoes.delete(String(chatId)); return falar(chatId, 'Cancelado.', MENU_KB(), msgId); }
    if (chave === 'limpar' && valor === 'go') return limparChat(chatId, msgId, ctx);
    if (chave === 'reconectar' && valor === 'go') {
      try { if (dep && dep.forcarReconexao) dep.forcarReconexao('bot-telegram'); }
      catch (e) { return falar(chatId, '❌ Falha ao disparar reconexão: ' + e.message, null, msgId); }
      return falar(chatId, '🔄 Reconexão disparada. Aguarde ~10s e mande /status para conferir.', null, msgId);
    }
    if (!s) return falar(chatId, 'Essa sessão expirou.', MENU_KB(), msgId);
    if (chave === 'refazer') {
      if (s.fluxo === 'msg') return abrirLivre(chatId, msgId);
      if (s.fluxo === 'cupom') { const s2 = abrir(chatId, 'cupom'); s2.passo = 'loja'; return pedirPassoCupom(chatId, s2, msgId); }
      s.passo = s.fluxo === 'oferta' ? 'link' : 'texto';
      return falar(chatId, 'Manda de novo.', teclado([[['❌ Cancelar', 'a:cancelar']]]), msgId);
    }
    if (chave === 'enviar' || chave === 'fila' || chave === 'base') return confirmarEnvio(chatId, s, chave, msgId);
    // Card antigo (antes da chave de prioridade): liga a prioridade e envia na janela.
    if (chave === 'enviarp') { s.dados.quando = 'janela'; s.dados.prioridade = true; return confirmarEnvio(chatId, s, 'enviar', msgId); }
    if (chave === 'forcar') return confirmarEnvio(chatId, s, 'enviar', msgId, true);
    return;
  }

  if (!s) return falar(chatId, 'Essa sessão expirou.', MENU_KB(), msgId);

  if (ns === 'o' && chave === 'campo') {
    const d = s.dados;
    const op = partes[3];
    const ROT = { gatilho: '🚨 GATILHO', titulo: '📝 NOME DO PRODUTO', preco: '💲 POR (sem cupom, R$)', precoDe: '🔖 DE (valor original, R$)' };
    if (!ROT[valor]) return;
    if (op === '__original') { delete d[valor]; await falar(chatId, '⏳ Remontando a oferta...', null, msgId); return previewOferta(chatId, s, msgId); }
    if (op === '__sem') { d[valor] = valor === 'precoDe' ? null : ''; await falar(chatId, '⏳ Remontando a oferta...', null, msgId); return previewOferta(chatId, s, msgId); }
    s.passo = 'ocampo:' + valor;
    s.cardId = msgId;
    const linhas = [];
    if (valor === 'precoDe') linhas.push([['🚫 Sem preço De', 'o:campo:precoDe:__sem']]);
    if (valor === 'gatilho' && d.gatilho) linhas.push([['🧹 Sem gatilho', 'o:campo:gatilho:__sem']]);
    if (d[valor] !== undefined) linhas.push([['↩️ Voltar ao da loja', 'o:campo:' + valor + ':__original']]);
    linhas.push([['⬅️ Voltar', 'o:voltar']]);
    const lido = valor === 'preco' ? d.produto?.preco : valor === 'precoDe' ? d.produto?.precoDe : valor === 'titulo' ? d.produto?.titulo : null;
    return falarPlano(chatId, ROT[valor] + '\n\n' + (valor === 'preco' || valor === 'precoDe'
      ? 'Digite o valor (ex: 199,90).' : 'Digite o texto.')
      + (lido ? '\nNa oferta agora: ' + lido : ''), teclado(linhas), msgId);
  }
  if (ns === 'o' && chave === 'voltar') { s.passo = 'preview'; return telaOferta(chatId, s, msgId); }
  if (ns === 'o' && chave === 'cman') {
    const d = s.dados;
    if (valor === 'so') {
      d.cupomManual = { codigo: d.codigoCupom, tipo: 'pct', valor: 0 };
      await falar(chatId, '⏳ Remontando a oferta...', null, msgId);
      return previewOferta(chatId, s, msgId);
    }
    d.cupomTipoPend = valor === 'reais' ? 'reais' : 'pct';
    s.passo = 'cupomvalor';
    s.cardId = msgId;
    return falar(chatId, d.cupomTipoPend === 'pct'
      ? 'Digite o *percentual* do cupom ' + d.codigoCupom + ' (ex: `10`).'
      : 'Digite o *valor em reais* do cupom ' + d.codigoCupom + ' (ex: `30`).',
      teclado([[['⬅️ Voltar', 'o:voltar']]]), msgId);
  }

  if (ns === 'o' && chave === 'imp') {
    const d = s.dados;
    if (valor === '__menu') {
      s.passo = 'importante';
      const linhas = linhasImportantesProntos(d.importante, 'o:imp:');
      if (d.importante) linhas.push([['Sem importante', 'o:imp:__sem']]);
      linhas.push([['⬅️ Voltar', 'o:imp:__voltar']]);
      // Sem parse_mode: o texto atual foi digitado a mao e pode ter * ou _.
      return falarPlano(chatId,
        'Toque num texto pronto ou digite o texto da linha IMPORTANTE.\nHoje: '
        + ((d.importante || '').trim() || 'vazia (a linha não sai)')
        + '\n\nProntos:\n' + listaImportantesProntos(),
        teclado(linhas), msgId);
    }
    if (valor === '__sem') d.importante = '';
    else if (valor !== '__voltar') {
      const pronto = IMPORTANTES_PRONTOS[Number(valor)];
      if (!pronto) return falar(chatId, 'Texto pronto não encontrado.', null, msgId);
      d.importante = pronto.texto;
    }
    return previewOferta(chatId, s, msgId);
  }

  if (ns === 'o' && chave === 'cupom') {
    if (valor === '__digitar') {
      s.passo = 'cupomcodigo';
      return falar(chatId,
        'Digite o *código do cupom*.\n\nVale qualquer cupom vigente da base desta loja — inclusive os que não couberam nos botões.',
        teclado([[['❌ Cancelar', 'a:cancelar']]]), msgId);
    }
    s.dados.codigoCupom = valor;
    delete s.dados.cupomManual;
    return previewOferta(chatId, s, msgId);
  }

  if (ns === 'c' && (chave === 'link' || chave === 'imp')) {
    const d = s.dados;
    const campo = chave === 'link' ? 'linkResgate' : 'importante';
    if (valor === '__menu') {
      s.passo = chave === 'link' ? 'cplink' : 'cimp';
      const linhas = chave === 'imp' ? linhasImportantesProntos(d.importante, 'c:imp:') : [];
      if (d[campo]) linhas.push([['🧹 Deixar vazio', 'c:' + chave + ':__sem']]);
      linhas.push([['⬅️ Voltar', 'c:' + chave + ':__voltar']]);
      return falarPlano(chatId, (chave === 'link'
        ? '🔗 LINK DE RESGATE\nMande a URL onde o cupom é resgatado (https://...).'
        : '⚠️ IMPORTANTE\nToque num texto pronto ou digite o seu.\n\nProntos:\n' + listaImportantesProntos())
        + '\n\nHoje: ' + (d[campo] || 'vazio'), teclado(linhas), msgId);
    }
    if (valor === '__sem') d[campo] = '';
    else if (valor !== '__voltar' && chave === 'imp') {
      const pronto = IMPORTANTES_PRONTOS[Number(valor)];
      if (pronto) d.importante = pronto.texto;
    }
    return previewCupom(chatId, s, msgId);
  }

  if (ns === 'c') {
    const d = s.dados;
    switch (chave) {
      case 'loja':
        if (valor === '__outra') { s.passo = 'loja'; return falar(chatId, 'Digite o *nome da loja*.', teclado([[['❌ Cancelar', 'a:cancelar']]]), msgId); }
        d.loja = valor; break;
      case 'codigo': d.codigo = ''; break;
      case 'tipo':   d.tipo = valor; break;
      case 'minimo':
        if (valor === '__digitar') { s.passo = 'minimo'; return falar(chatId, 'Digite o *valor mínimo* em reais.', teclado([[['❌ Cancelar', 'a:cancelar']]]), msgId); }
        // Nos dois casos nao ha numero de minimo; o que muda e a frase que o
        // template escolhe (afirmar "sem minimo" x mandar conferir na loja).
        d.minimo = null;
        d.minimoDesconhecido = valor === '__desconhecido';
        break;
      case 'limite':
        if (valor === '__digitar') { s.passo = 'limite'; return falar(chatId, 'Digite o *teto de desconto* em reais.', teclado([[['❌ Cancelar', 'a:cancelar']]]), msgId); }
        d.limite = null; break;
      case 'maximo':
        if (valor === '__digitar') { s.passo = 'maximo'; return falar(chatId, 'Digite o *preço máximo do produto* em reais.', teclado([[['❌ Cancelar', 'a:cancelar']]]), msgId); }
        d.maximo = null; break;
      case 'restrito':
        d.restrito = valor === '__sim'; break;
      case 'gatilho':
        if (valor === '__digitar') { s.passo = 'gatilho'; return falar(chatId, 'Digite o *gatilho*.', teclado([[['❌ Cancelar', 'a:cancelar']]]), msgId); }
        d.gatilho = ''; break;
      default: return;
    }
    s.passo = chave;                    // passo que acabou de ser respondido
    s.passo = proximoPassoCupom(s);     // avanca a partir dele
    return pedirPassoCupom(chatId, s, msgId);
  }
}

// ── ENTRADA DO WEBHOOK ───────────────────────────────────────────────────────
// ── TRAVA DE TOQUE REPETIDO ──────────────────────────────────────────────────
const travas = new Set();
function chaveTrava(chatId, data) {
  const r = /^r:(enviar|enviarp|descartar):([^:]+)/.exec(data);
  if (r) return chatId + ':r:' + r[2];
  // Troca de trilha: um toque por vez por item, senao o segundo redesenha a
  // tela com o estado de antes do primeiro.
  const tr = /^r:(tri|triauto):([^:]+)/.exec(data);
  if (tr) return chatId + ':t:' + tr[2];
  const mi = /^m:(ok|venc|pular):(.+)$/.exec(data);
  if (mi) return chatId + ':m:' + mi[2];
  if (/^a:(enviar|enviarp|fila|base|forcar)$/.test(data)) return chatId + ':a:envio';
  return null;
}

export async function tratarUpdateBotTsp(update) {
  if (!TOKEN) return;
  try {
    faxina.anotarUpdate(update);
    if (update.callback_query) {
      const cq = update.callback_query;
      const ctx = contextoCallback(cq.id);
      const chatId = cq.message?.chat?.id;
      if (!autorizado(chatId)) return void await ctx.toast();
      // Segundo toque com o primeiro ainda rodando: avisa e sai. Sessao e por
      // chat, entao os envios do assistente dividem uma trava so; card da fila
      // trava pelo id do item.
      const trava = chaveTrava(chatId, cq.data || '');
      if (trava && travas.has(trava)) return void await ctx.toast('⏳ Já estou processando — aguarde.');
      // Toque que resolve o item guarda a resposta para o fim: e nela que vai o
      // desfecho. Os demais respondem ja, senao o botao fica girando enquanto o
      // servidor remonta a mensagem.
      if (!/^(r:(enviar|descartar):|a:limpar:go|m:(ok|venc|pular):)/.test(cq.data || '')) await ctx.toast();
      if (trava) travas.add(trava);
      try {
        return await tratarBotao(chatId, cq.message.message_id, cq.data || '', ctx);
      } finally {
        if (trava) travas.delete(trava);
        // Rede de seguranca: caminho que nao encerrou card nenhum ainda precisa
        // desligar o relogio do botao.
        await ctx.toast();
      }
    }
    const m = update.message;
    if (!m) return;
    const chatId = m.chat?.id;
    if (!autorizado(chatId)) {
      // Sem lista configurada ninguem opera — bot exposto seria disparo aberto.
      console.warn(`[BOT-TSP] Mensagem de chat nao autorizado: ${chatId}`);
      return void await tg('sendMessage', { chat_id: chatId, text: `Sem permissão. Seu ID: ${chatId}` });
    }
    if (m.text) return await tratarTexto(chatId, m.text, m.message_id);
  } catch (e) {
    console.error('[BOT-TSP] Erro no update:', e.message);
  }
}

// ── BOOT ─────────────────────────────────────────────────────────────────────
export async function bootBotTsp(deps) {
  dep = deps;
  if (!TOKEN) { console.log('[BOT-TSP] TELEGRAM_BOT_TOKEN ausente — bot desligado.'); return; }
  faxina.iniciar();
  if (!ADMINS.size) console.warn('[BOT-TSP] TELEGRAM_BOT_ADMINS vazio — o bot vai recusar todo mundo.');

  const base = process.env.BOT_TSP_URL
    || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '');
  if (!base) { console.warn('[BOT-TSP] Sem URL publica — defina BOT_TSP_URL para registrar o webhook.'); return; }

  const url = base.replace(/\/$/, '') + BOT_TSP_PATH;
  const d = await tg('setWebhook', { url, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
  console.log(d.ok ? `[BOT-TSP] Webhook registrado em ${url}` : `[BOT-TSP] Falha ao registrar webhook: ${d.description}`);

  await tg('setMyCommands', { commands: [
    { command: 'menu',     description: 'Abrir o menu' },
    { command: 'cupom',    description: 'Criar um cupom' },
    { command: 'oferta',   description: 'Criar uma oferta a partir de um link' },
    { command: 'msg',      description: 'Mensagem livre para os grupos' },
    { command: 'fila',     description: 'Ofertas de produto esperando decisão' },
    { command: 'inserir',  description: 'Cupons do ML para inserir na conta' },
    { command: 'autoinserir', description: 'Estado da inserção automática de cupons no ML' },
    { command: 'limpar',   description: 'Apagar do chat o que já foi aprovado ou descartado' },
    { command: 'status',   description: 'Ver a saúde do servidor (WhatsApp, fila, publicações)' },
    { command: 'reconectar', description: 'Reconectar o WhatsApp (com confirmação)' },
    { command: 'cancelar', description: 'Cancelar o que está em andamento' },
  ]});
}
