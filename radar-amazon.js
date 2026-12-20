// ═══════════════════════════════════════════════════════════════════════════
// radar-amazon.js — Radar de ofertas de marketplace para o Gestão TSP
//
// Fluxo: grupo-fonte (WhatsApp) -> link Amazon -> ASIN -> Creators API
//        -> link com o SEU partnerTag -> mensagem no formato da aba Oferta
//        -> filaPendentes com tipoConteudo 'oferta_amazon'
//
// A Creators API substituiu a PA-API 5.0 (descontinuada em 15/05/2026).
// Autenticacao: OAuth client_credentials via Login with Amazon.
// Brasil fica na regiao NA -> token endpoint api.amazon.com.
//
// Requisitos no Railway:
//   AMZ_CLIENT_ID      credencial da Creators API
//   AMZ_CLIENT_SECRET  segredo da Creators API
//   AMZ_PARTNER_TAG    ex: tudosobrepromos-20
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { comContextoTenant, tenantContexto } from './tenants.js';
import { agendarPush } from './sync-github.js';
import { rodapeOferta, rodapeCupom, rodapesRegras, credencialTsp, tagAmazonDoGrupo, trocasDeLinkDoGrupo } from './config-tsp.js';
import { resolverPrecoDe, FONTE_TEXTO } from './preco-de.js';
import { pedirPaginaAmazon } from './paginas-amazon.js';

const SESSAO_DIR      = './sessao';

// ═══════════ ESTADO POR OPERADOR (fase 2.2b) ═══════════
// Todo o estado deste modulo (radar_config, dedup, base de cupons, templates,
// vitrine, listas, token Amazon) vive num mapa por tenant. E() resolve o
// operador do contexto da requisicao (AsyncLocalStorage); fora de requisicao
// — pipelines, workers, boot — cai no tenant padrao, a operacao original.
// O padrao mantem o layout historico na raiz de ./sessao; os demais em
// ./sessao/tenants/<id>/, espelhado em tenants/<id>/ no repo de dados.
const TENANT_RAIZ = 'tsp';
const _estados = new Map();          // tenantId -> estado do modulo
let _moduloPronto = false;           // vira true na ultima linha do modulo

function novoEstado() {
  return {
    cfg: { ...CFG_PADRAO },
    vistos: {},            // asin -> { preco, ts }
    cupons: {},            // chave -> registro
    templates: {},
    vitrine: {},
    listas: {},
    token: { valor: null, expiraEm: 0 },
  };
}

function tenantAtual() { return tenantContexto() || TENANT_RAIZ; }
function E() { return estadoDe(tenantAtual()); }

function estadoDe(id) {
  if (!_estados.has(id)) {
    _estados.set(id, novoEstado());  // antes de hidratar: corta recursao
    // O tenant raiz e hidratado pelas chamadas top-level historicas deste
    // modulo (ordem preservada — evita TDZ das consts declaradas adiante).
    // Os demais so aparecem via requisicao, com o modulo ja pronto.
    if (id !== TENANT_RAIZ && _moduloPronto) hidratarTenant(id);
  }
  return _estados.get(id);
}

function hidratarTenant(id) {
  comContextoTenant(id, () => {
    carregarRadarConfig(); carregarVistos(); carregarCuponsBase();
    carregarTemplates(); carregarVitrine(); carregarListas();
  });
  console.log('[RADAR] Estado do operador "' + id + '" hidratado do disco.');
}

// Recarrega do disco os operadores ja em memoria (usado apos /sync/pull).
export function recarregarRadarTenants() {
  for (const id of _estados.keys()) {
    if (id !== TENANT_RAIZ) hidratarTenant(id);
  }
}

// Caminho local do arquivo do tenant atual (cria a pasta de tenants novos).
function cT(nome) {
  const t = tenantAtual();
  if (t === TENANT_RAIZ) return SESSAO_DIR + '/' + nome;
  const dir = SESSAO_DIR + '/tenants/' + t;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir + '/' + nome;
}
// Caminho relativo para o push (raiz ou tenants/<id>/).
function pT(nome) {
  const t = tenantAtual();
  return t === TENANT_RAIZ ? nome : 'tenants/' + t + '/' + nome;
}

const LINK_CONVITE_OFERTAS = 'https://chat.whatsapp.com/Ia5ZTqeTJdXHG5OT9LUwz8';

// ── CONFIG ────────────────────────────────────────────────────────────────

const CFG_PADRAO = {
  // jid -> 'fonte' | 'destino'. Gravado pela aba Grupos do painel.
  papeis: {},
  // TRILHAS: a unidade de configuracao do radar. Cada trilha tem as PROPRIAS
  // fontes e os PROPRIOS destinos, e a regra e uma so — o que a fonte da trilha
  // captura vai para os destinos da mesma trilha.
  //
  //   { id, nome, categoria, fontes: [jid], destinos: [jid] }
  //
  // categoria vazia = trilha geral, entrega tudo o que capturou. Categoria
  // preenchida = trilha de nicho, entrega so o que o classificador confirmou
  // ser daquela categoria (confianca acima do limiar).
  //
  // O mesmo grupo pode ser fonte de VARIAS trilhas: um grupo generico marcado
  // em Geral e em Bebidas alimenta os dois, cada um pela sua regra. Destinos
  // repetidos entre trilhas recebem uma vez so.
  //
  // `papeis` continua existindo e e DERIVADO daqui (ver sincronizarPapeis):
  // todo o resto do servidor — captura, monitoramento por grupo, censo — le de
  // papeis, e nao precisou mudar.
  trilhas: [],
  ativo: true,
  descontoMinimo: 5,      // % — abaixo disso descarta, salvo se for deal relampago
  dedupHoras: 24,
  // Leitura de preco fora da janela de disparo. Ligada, o radar continua lendo
  // 24h para alimentar a serie de precos, mas so dispara dentro da janela.
  leituraForaJanela: true,
  leituraTtlHoras: 6,      // nao rele o mesmo produto antes disso
  leituraTetoHora: 120,    // teto de leituras por loja por hora
  // Vazio de proposito: resolvido no uso via credencialTsp — um tenant novo
  // NAO pode nascer com a partner tag da operacao original.
  partnerTag: '',
  gatilhoPadrao: '',      // texto opcional no topo da mensagem
  // Janela de publicacao dos cupons no auto-envio. Antes era o horario fixo da
  // fila CDV (8h-21h) no codigo; virou config porque cupom e oferta tem ritmos
  // diferentes e quem decide isso e o operador, nao o deploy.
  janelaCupom: { inicio: '08:00', fim: '21:00', dias: 'todos', intervaloSeg: 90 },
  // Turnos fixos de qual numero dispara o TSP. Vazio ou inativo = tudo pela
  // conta principal (comportamento historico). Fora de qualquer turno tambem
  // cai na principal: a mensagem nunca deixa de sair por causa da escala.
  turnosTsp: { ativo: false, turnos: [] },
  // Qual numero dispara em CADA grupo de destino. Complementa a escala de
  // turnos em vez de substituir: grupo COM atribuicao sai sempre pelo numero
  // dele, grupo SEM atribuicao cai no turno vigente (e, na falta de turno, na
  // principal). Existe porque a carga que o WhatsApp enxerga e por numero e por
  // grupo — nao por horario: espalhar 40 grupos entre tres numeros so funciona
  // se cada grupo tiver dono fixo. Dono fixo tambem deixa o remetente coerente
  // dentro do grupo, que e o que o membro percebe.
  //   { ativo: bool, mapa: { '<jid>@g.us': '<apelido da conta>' } }
  numerosGrupo: { ativo: false, mapa: {} },
  // Pausa entre um grupo e outro quando a MESMA mensagem e replicada para
  // varios destinos. Era 3-5s fixo no server.js: virou config porque o ritmo
  // seguro muda conforme o numero de grupos e a idade da conta, e ajustar isso
  // nao pode depender de redeploy.
  espacamentoGrupos: { minSeg: 3, maxSeg: 5 },
  // Pausa entre uma PUBLICACAO e a proxima — outra coisa do espacamento acima,
  // que separa grupos dentro do mesmo despacho. Este separa despachos: duas
  // ofertas diferentes nunca caem no mesmo grupo no mesmo instante.
  // 45-75s calibrado sobre o historico de setembro/26: a operacao ja roda com
  // intervalo mediano de 125s e pico de 29 despachos/hora, entao a faixa fica
  // ociosa na maior parte do dia e so age nas rajadas — que eram 27% dos
  // envios saindo com menos de 30s de diferenca, varios no mesmo segundo.
  intervaloPublicacoes: { minSeg: 45, maxSeg: 75 },
};


export function carregarRadarConfig() {
  try {
    if (existsSync(cT('radar_config.json'))) {
      E().cfg = { ...CFG_PADRAO, ...JSON.parse(readFileSync(cT('radar_config.json'), 'utf-8')) };
      migrarParaTrilhas();
      const f = radarFontes().length, d = radarDestinos().length;
      console.log(`[MKT] Config carregada — ${f} grupo(s) fonte, ${d} destino, `
        + `${(E().cfg.trilhas || []).length} trilha(s).`);
    } else {
      console.log('[MKT] Sem config em disco, usando padrao.');
    }
  } catch (e) {
    console.log('[MKT] Erro ao carregar config:', e.message);
  }
  return E().cfg;
}

export function radarConfig() { return E().cfg; }

export function salvarRadarConfig(novo = {}) {
  // `papeis` e `trilhas` NAO entram por aqui: papeis e derivado das trilhas e
  // trilhas tem gravacao propria, que valida antes. Aceitar os dois caminhos
  // deixaria a tela e o disco discordando sem ninguem perceber.
  const { papeis: _p, trilhas: _t, ...resto } = novo;
  E().cfg = { ...E().cfg, ...resto };
  try {
    writeFileSync(cT('radar_config.json'), JSON.stringify(E().cfg, null, 2), 'utf-8');
    agendarPush(pT('radar_config.json'));
  } catch (e) {
    console.log('[MKT] Erro ao salvar config:', e.message);
  }
  return E().cfg;
}

export function radarFontes() {
  return Object.keys(E().cfg.papeis || {}).filter(j => E().cfg.papeis[j] === 'fonte');
}
export function radarDestinos() {
  return Object.keys(E().cfg.papeis || {}).filter(j => E().cfg.papeis[j] === 'destino');
}
export function ehFonteRadar(jid) {
  return E().cfg.ativo !== false && E().cfg.papeis?.[jid] === 'fonte';
}

// ── TRILHAS ───────────────────────────────────────────────────────────────

const RE_JID_GRUPO_MKT = /^[\d-]{5,}@g\.us$/;
// Canal do Telegram como fonte do radar: 'tg:<channelId>'. So FONTE — destino
// e sempre grupo de WhatsApp, porque e la que a oferta e publicada.
const RE_FONTE_TELEGRAM_MKT = /^tg:\d{5,}$/;

export function trilhas() {
  return (E().cfg.trilhas || []).map(t => ({
    id: String(t.id || ''),
    nome: String(t.nome || ''),
    categoria: String(t.categoria || '').trim(),
    fontes:   Array.isArray(t.fontes)   ? t.fontes.slice()   : [],
    destinos: Array.isArray(t.destinos) ? t.destinos.slice() : [],
  }));
}

/** Trilhas gerais (sem categoria): entregam tudo o que capturam. */
export function trilhasGerais() { return trilhas().filter(t => !t.categoria); }

/**
 * `papeis` deixa de ser editado a mao e passa a ser o retrato das trilhas.
 * Manter os dois em sincronia aqui — e nao em cada chamador — e o que permite
 * que captura, monitoramento e censo sigam lendo papeis sem alteracao nenhuma.
 * Grupo em nenhuma trilha perde o papel: era isso ou deixar orfao capturando.
 */
function sincronizarPapeis() {
  const p = {};
  for (const t of trilhas()) {
    for (const j of t.fontes)   p[j] = 'fonte';
    for (const j of t.destinos) p[j] = 'destino';
  }
  E().cfg.papeis = p;
  return p;
}

/**
 * Config antiga (papeis soltos + categoriasDestino/categoriaFonte) vira trilha.
 * Roda uma vez, no carregamento: sem isso, subir esta versao apagaria a
 * marcacao de todo mundo — o pior tipo de "migracao" que existe.
 */
function migrarParaTrilhas() {
  const cfg = E().cfg;
  if (Array.isArray(cfg.trilhas) && cfg.trilhas.length) { sincronizarPapeis(); return; }

  const papeis = cfg.papeis || {};
  const catDest = cfg.categoriasDestino || {};
  const catFonte = cfg.categoriaFonte || {};
  const fontes   = Object.keys(papeis).filter(j => papeis[j] === 'fonte');
  const destinos = Object.keys(papeis).filter(j => papeis[j] === 'destino');
  const catsDe = (j) => {
    const v = catDest[j];
    return Array.isArray(v) ? v.filter(Boolean) : (v ? [String(v)] : []);
  };

  const lista = [{
    id: 'geral', nome: 'Ofertas gerais', categoria: '',
    // Fonte com categoria fixa no modelo antigo nao alimentava o geral.
    fontes: fontes.filter(j => !catFonte[j]),
    destinos: destinos.filter(j => !catsDe(j).length),
  }];
  const nichos = [...new Set([...destinos.flatMap(catsDe), ...Object.values(catFonte)])].filter(Boolean);
  for (const cat of nichos) {
    lista.push({
      id: cat, nome: cat, categoria: cat,
      // Sem fonte especifica, a trilha herda as fontes gerais: o comportamento
      // anterior era justamente "qualquer fonte alimenta o nicho pela categoria".
      fontes: fontes.filter(j => catFonte[j] === cat).length
        ? fontes.filter(j => catFonte[j] === cat)
        : fontes.slice(),
      destinos: destinos.filter(j => catsDe(j).includes(cat)),
    });
  }
  cfg.trilhas = lista;
  delete cfg.categoriasDestino;
  delete cfg.categoriaFonte;
  sincronizarPapeis();
  console.log('[MKT] Config migrada para trilhas — ' + lista.length + ' trilha(s).');
}

/**
 * Grava as trilhas. Valida antes: uma trilha malformada aqui vira oferta
 * caindo no grupo errado, que e o erro mais caro desta operacao.
 * @param {Array} lista
 * @param {(cat:string)=>boolean} categoriaExiste — validador da taxonomia,
 *        injetado pelo chamador (este modulo nao conhece o categorizador).
 */
export function salvarTrilhas(lista, categoriaExiste) {
  if (!Array.isArray(lista)) throw new Error('Trilhas invalidas: esperado uma lista.');
  const vistos = new Set();
  const papelDe = new Map();   // jid -> 'fonte' | 'destino', para pegar conflito
  const limpas = [];

  for (const bruta of lista) {
    const t = bruta && typeof bruta === 'object' ? bruta : {};
    const nome = String(t.nome || '').trim();
    if (!nome) throw new Error('Toda trilha precisa de um nome.');
    const id = String(t.id || '').trim() || nome.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    if (vistos.has(id)) throw new Error('Trilha duplicada: "' + nome + '".');
    vistos.add(id);

    const categoria = String(t.categoria || '').trim();
    if (categoria && typeof categoriaExiste === 'function' && !categoriaExiste(categoria)) {
      throw new Error('Trilha "' + nome + '": categoria "' + categoria + '" nao existe na taxonomia.');
    }

    const norm = (arr, papel) => [...new Set((Array.isArray(arr) ? arr : []).map(x => String(x || '').trim()).filter(Boolean))]
      .map(j => {
        if (!RE_JID_GRUPO_MKT.test(j)) {
          if (RE_FONTE_TELEGRAM_MKT.test(j)) {
            if (papel !== 'fonte') throw new Error('Trilha "' + nome + '": canal do Telegram (' + j + ') so pode ser fonte, nunca destino.');
          } else {
            throw new Error('Trilha "' + nome + '": "' + j + '" nao e um JID de grupo.');
          }
        }
        const outro = papelDe.get(j);
        // Um grupo que le E publica realimenta o proprio radar: a oferta que ele
        // recebe volta como captura na rodada seguinte.
        if (outro && outro !== papel) {
          throw new Error('O grupo ' + j + ' esta como fonte e como destino ao mesmo tempo.');
        }
        papelDe.set(j, papel);
        return j;
      });

    limpas.push({ id, nome, categoria, fontes: norm(t.fontes, 'fonte'), destinos: norm(t.destinos, 'destino') });
  }

  E().cfg.trilhas = limpas;
  sincronizarPapeis();
  try {
    writeFileSync(cT('radar_config.json'), JSON.stringify(E().cfg, null, 2), 'utf-8');
    agendarPush(pT('radar_config.json'));
  } catch (e) {
    console.log('[MKT] Erro ao salvar trilhas:', e.message);
  }
  return limpas;
}

/** Destinos das trilhas GERAIS. Usado por cupom e mensagem manual, que nao tem categoria. */
export function destinosGerais() {
  return [...new Set(trilhasGerais().flatMap(t => t.destinos))];
}

/**
 * Destinos das trilhas escolhidas a mao no painel (gerador manual). Ids que nao
 * existem mais sao ignorados: trilha apagada nao pode derrubar o envio.
 * Lista vazia devolve vazio — quem decide o fallback para as gerais e o chamador.
 */
export function destinosDasTrilhas(ids) {
  const alvo = new Set((Array.isArray(ids) ? ids : []).map(x => String(x || '').trim()).filter(Boolean));
  if (!alvo.size) return [];
  return [...new Set(trilhas().filter(t => alvo.has(t.id)).flatMap(t => t.destinos))];
}

/**
 * Para onde vai esta oferta. Uma trilha entrega quando:
 *   - a fonte da oferta esta nas fontes dela, E
 *   - ela e geral, OU a categoria confirmada da oferta e a categoria dela.
 * Oferta sem fonte conhecida (feed Awin, disparo do painel) cai nas gerais.
 */
/**
 * A fonte alimenta EXCLUSIVAMENTE trilhas desta categoria? Um grupo que so
 * publica bebe ja e, ele proprio, uma declaracao de categoria — exigir que o
 * classificador redescubra isso pelo titulo joga fora o sinal mais confiavel
 * que existe. Derivado das trilhas em vez de ser um flag gravado: assim o
 * painel nao consegue perder a marcacao ao salvar, e mover a fonte para uma
 * trilha geral desliga o comportamento sozinho.
 */
function fonteDedicadaA(fonte, categoria) {
  if (!fonte || !categoria) return false;
  const cats = new Set();
  for (const t of trilhas()) {
    if (!t.fontes.includes(fonte)) continue;
    cats.add(t.categoria || '');     // '' = trilha geral
  }
  return cats.size === 1 && cats.has(categoria);
}

/** Esta trilha entrega esta oferta? Regra unica, usada tambem no diagnostico. */
function trilhaEntrega(t, { fonte, categoria, categoriaConfiavel, nichoBarrado }) {
  if (!t.categoria) return true;
  // Curadoria do nicho reprovou o produto: esta trilha recusa, venha de onde vier.
  if (nichoBarrado && t.categoria === nichoBarrado) return false;
  if (categoriaConfiavel && t.categoria === categoria) return true;
  // Fonte dedicada NAO abre mais a trilha sozinha (decisao de 05/11/2026): o
  // grupo-fonte "de bebe" tambem posta ar-condicionado, lavadora, pipoqueira,
  // controle de videogame — e tudo o que o classificador nao reconhecia saia no
  // grupo Baby e Kids. Agora a trilha de nicho so entrega com a categoria
  // confirmada; o que fica sem categoria vai para revisao (card no bot), onde o
  // operador pode marcar a trilha a mao. NICHO_FONTE_LIBERA=1 volta ao antigo.
  if (process.env.NICHO_FONTE_LIBERA === '1' && fonteDedicadaA(fonte, t.categoria)) {
    return !(categoriaConfiavel && categoria && categoria !== t.categoria);
  }
  return false;
}

/**
 * Categoria de nicho a que esta fonte se dedica (alimenta so trilhas daquela
 * categoria), ou null. Usado para explicar por que uma oferta de fonte de nicho
 * ficou sem destino: nao e configuracao errada, e produto fora do nicho.
 */
export function nichoDaFonte(fonte) {
  const f = String(fonte || '').trim();
  if (!f) return null;
  for (const t of trilhas()) {
    if (t.categoria && t.fontes.includes(f) && fonteDedicadaA(f, t.categoria)) return t.categoria;
  }
  return null;
}

/**
 * Categorias de nicho desta fonte quando ela alimenta SO trilhas de nicho (uma
 * ou varias) e nenhuma trilha geral; senao lista vazia. E o nichoDaFonte sem a
 * exigencia de nicho unico (07/12/2026): o grupo "OFERTAS INSANAS DA BLACK" e
 * fonte de Bebidas e de Ferramentas, e produto fora dos dois ficava sem destino
 * e virava card (#63931), porque a regra "fora do nicho" so via fonte de um
 * nicho so.
 */
export function nichosSoDaFonte(fonte) {
  const f = String(fonte || '').trim();
  if (!f) return [];
  const cats = new Set();
  for (const t of trilhas()) {
    if (!t.fontes.includes(f)) continue;
    if (!t.categoria) return [];      // tambem alimenta trilha geral
    cats.add(t.categoria);
  }
  return [...cats];
}

export function destinosDaOferta({ fonte, categoria, categoriaConfiavel, nichoBarrado } = {}) {
  const cat = String(categoria || '').trim();
  const f = String(fonte || '').trim();
  const candidatas = f ? trilhas().filter(t => t.fontes.includes(f)) : trilhasGerais();
  const alvos = candidatas
    .filter(t => trilhaEntrega(t, { fonte: f, categoria: cat, categoriaConfiavel, nichoBarrado }))
    .flatMap(t => t.destinos);
  return [...new Set(alvos)];
}

/**
 * Roteamento trilha a trilha, estruturado. Base do log (explicarRoteamento) e
 * do card de revisao do bot: os dois leem a MESMA regra (trilhaEntrega), entao
 * o card nunca diz "vai para Bebidas" quando o despacho mandaria para outro
 * lugar. So lista as trilhas candidatas — as que tem a fonte da oferta, ou as
 * gerais quando a oferta nao tem fonte conhecida.
 * @returns {Array<{id:string,nome:string,categoria:string|null,entrega:boolean,porFonte:boolean,destinos:number}>}
 */
export function detalharRoteamento({ fonte, categoria, categoriaConfiavel, nichoBarrado } = {}) {
  const cat = String(categoria || '').trim();
  const f = String(fonte || '').trim();
  const candidatas = f ? trilhas().filter(t => t.fontes.includes(f)) : trilhasGerais();
  return candidatas.map(t => {
    const entrega = trilhaEntrega(t, { fonte: f, categoria: cat, categoriaConfiavel, nichoBarrado });
    // Entregou sem a categoria confirmada bater: foi a fonte dedicada que abriu.
    const porFonte = !!(entrega && t.categoria && !(categoriaConfiavel && t.categoria === cat));
    return { id: t.id, nome: t.nome, categoria: t.categoria || null, entrega, porFonte, destinos: t.destinos.length };
  });
}

/** Diagnostico para o log: quais trilhas entregaram e quais recusaram. */
export function explicarRoteamento(rota = {}) {
  const det = detalharRoteamento(rota);
  if (!det.length) return 'nenhuma trilha tem esta fonte';
  return det.map(t => t.nome + (t.entrega ? (t.porFonte ? ' ✓(fonte)' : ' ✓') : ' ✗')).join(', ');
}

// ── RODAPE EXTRA POR NICHO (convite cruzado) ──────────────────────────────
// Um bloco de texto anexado ao FINAL da mensagem, decidido por GRUPO de destino
// no momento do envio. Existe separado do rodape do template porque a pergunta
// que ele responde ("este grupo aqui deveria receber um convite para o grupo de
// bebidas?") so tem resposta depois de saber para qual grupo a mensagem vai — e
// o corpo do template e renderizado uma vez para todos os destinos.
//
// Nada aqui reescreve a mensagem: so acrescenta. Lista de regras vazia, ou
// nenhuma regra casando, devolve string vazia e o envio segue identico ao que
// era antes desta camada existir.

/**
 * O grupo `jid` e destino de alguma trilha de NICHO? Com `categoria`, so conta
 * a trilha daquele nicho. Exportado para o monitor de precos poder separar,
 * dentro do mesmo conjunto de alvos, quem e grupo nichado e quem e grupo geral
 * — sem isso o envio e indivisivel e nao ha como publicar no nicho segurando o
 * geral.
 */
export function ehDestinoDeNicho(jid, categoria = null) {
  return ehGrupoDoNicho(jid, categoria ? [categoria] : []);
}

/** O grupo `jid` e destino de uma trilha de nicho da categoria `cat`? */
function ehGrupoDoNicho(jid, categorias) {
  if (!jid) return false;
  return trilhas().some(t =>
    t.categoria
    && t.destinos.includes(jid)
    && (!categorias.length || categorias.includes(t.categoria)));
}

/**
 * Texto do rodape extra para um destino. Primeira regra que casa vence —
 * empilhar duas viraria uma mensagem com dois convites no rodape.
 * Escopos: 'fora-da-trilha' / 'so-trilha' / 'todos' exigem categoria do
 * produto confirmada quando a regra tem categorias; 'grupo-do-nicho' olha so o
 * grupo (destino de trilha de uma das categorias da regra), qualquer produto.
 * @param {{jid?:string, tipo?:'oferta'|'cupom'|'manual', categoria?:string|null,
 *          categoriaConfiavel?:boolean}} ctx
 * @returns {string} texto a anexar, ou '' quando nenhuma regra se aplica.
 */
export function rodapeExtraParaGrupo(ctx = {}) {
  let regras;
  try { regras = rodapesRegras(tenantAtual()); }
  catch (e) { console.log('[RODAPE] Nao deu para ler as regras:', e.message); return ''; }
  if (!regras.length) return '';

  const tipo = String(ctx.tipo || 'oferta').toLowerCase();
  const cat  = String(ctx.categoria || '').trim();
  const jid  = String(ctx.jid || '').trim();

  for (const r of regras) {
    if (!r.ativo) continue;
    if (!r.tipos.includes(tipo)) continue;
    // 'grupo-do-nicho': vale em todo envio ao grupo destino da trilha de uma
    // das categorias da regra, qualquer que seja a categoria do produto (nao
    // exige categoria confirmada). Sem categorias, nunca casa.
    if (r.escopo === 'grupo-do-nicho') {
      if (!r.categorias.length) continue;
      if (ehGrupoDoNicho(jid, r.categorias)) return r.texto;
      continue;
    }
    // Regra por categoria so vale com classificacao CONFIRMADA: a mesma trava
    // do roteamento de nicho. Convidar para o grupo de bebidas com base num
    // palpite do classificador e pior do que nao convidar.
    if (r.categorias.length) {
      if (!cat || !ctx.categoriaConfiavel) continue;
      if (!r.categorias.includes(cat)) continue;
    }
    if (r.escopo !== 'todos') {
      const dentro = ehGrupoDoNicho(jid, r.categorias);
      if (r.escopo === 'fora-da-trilha' && dentro) continue;
      if (r.escopo === 'so-trilha' && !dentro) continue;
    }
    return r.texto;
  }
  return '';
}

/** Mensagem + rodape extra do destino. Sem regra aplicavel, devolve a original. */
export function comRodapeExtra(mensagem, ctx = {}) {
  const msg = String(mensagem ?? '');
  let extra = '';
  // Envio nunca pode cair por causa de rodape: qualquer falha aqui vira
  // mensagem sem o bloco extra, nao mensagem nao enviada.
  try { extra = rodapeExtraParaGrupo(ctx); }
  catch (e) { console.log('[RODAPE] Falha ao resolver rodape extra:', e.message); }
  if (!extra) return msg;
  // Rodape extra que tambem e CONVITE para grupo substitui o convite que ja
  // veio no corpo do template (rodape fixo de cupom/oferta). Sem isso a
  // mensagem saia com dois "Convide seus amigos..." empilhados no fim.
  if (ehLinhaDeConvite(extra)) {
    const linhas = msg.split('\n');
    const filtradas = linhas.filter(l => !ehLinhaDeConvite(l));
    if (filtradas.length !== linhas.length) {
      return filtradas.join('\n').replace(/\s+$/, '') + '\n\n' + extra;
    }
  }
  return msg + '\n\n' + extra;
}

/** Linha (ou bloco) que convida para entrar em grupo: texto padrao do rodape
 *  ou link de convite do WhatsApp / distribuidor de grupos. */
function ehLinhaDeConvite(texto) {
  const t = String(texto || '');
  return /convide\s+seus\s+amigos/i.test(t) || /chat\.whatsapp\.com\//i.test(t);
}

// ── TAG DE AFILIADO POR GRUPO DE DESTINO ──────────────────────────────────
// Mesma logica do rodape extra, pelo mesmo motivo: a pergunta ("a comissao
// deste grupo vai para qual conta?") so tem resposta depois de saber o destino,
// e o corpo da mensagem e renderizado uma vez para todos.
//
// O link chega aqui com a tag do pool rotativo (posta por comRastreio). Para os
// grupos do mapa em config_tsp.afiliados.tagsPorGrupo, essa tag e trocada pela
// tag do associado dono do grupo. Grupo fora do mapa devolve a mensagem
// EXATAMENTE como entrou — nem uma nova string e alocada.
//
// So Amazon: as outras lojas nao usam `tag` na URL e uma reescrita ali quebraria
// a atribuicao da rede.

// Sufixo fechado, nao `amazon.<qualquer coisa>`: um host como
// `amazon.com.br.dominio-de-terceiro.net` casaria no padrao aberto e receberia
// a tag de afiliado numa URL que nao e da Amazon.
const RE_HOST_AMAZON = /(^|\.)amazon\.(com|com\.br|com\.mx|com\.au|com\.tr|co\.uk|co\.jp|de|fr|es|it|nl|se|pl|ca|in|ae|sa|sg|eg)$/i;
// Mesmo formato que RE_TAG_AMAZON valida no pool, repetido aqui de proposito:
// aquela constante e declarada mais abaixo no arquivo e depender da ordem de
// avaliacao para uma funcao chamada em todo envio nao vale o risco.
const RE_TAG_DESTINO = /^[a-z0-9][a-z0-9-]{1,40}-\d{2}$/i;

/** URL da Amazon com a tag trocada. Qualquer outra URL volta intacta. */
export function trocarTagAmazon(url, tag) {
  if (!url || !tag) return url;
  try {
    const u = new URL(url);
    if (!RE_HOST_AMAZON.test(u.hostname)) return url;
    if (!RE_TAG_DESTINO.test(tag)) return url;
    u.searchParams.set('tag', tag);
    return u.toString();
  } catch { return url; }
}

/**
 * Substitui os links de afiliado FIXOS (os de resgate de cupom) pelos do grupo.
 * Troca literal, e nao reescrita de query string, porque esses links sao
 * encurtados: a tag mora do outro lado do redirect e mexer na URL nao muda a
 * conta que recebe.
 */
function comLinksDoGrupo(msg, jid) {
  let pares = [];
  try { pares = trocasDeLinkDoGrupo(jid, tenantAtual()); }
  catch (e) { console.log('[TAG-GRUPO] Nao deu para ler os links do grupo:', e.message); return msg; }
  if (!pares.length) return msg;
  let out = msg;
  for (const [de, para] of pares) out = out.split(de).join(para);
  return out;
}

/**
 * Mensagem preparada para o destino: links de afiliado fixos trocados pelos do
 * grupo e URLs da Amazon reapontadas para a tag dele. Grupo sem nenhum override
 * recebe a mensagem original, byte a byte.
 * @param {string} mensagem texto ja renderizado, com a tag do pool
 * @param {string} jid      grupo de destino
 */
export function comTagDoGrupo(mensagem, jid) {
  // Links fixos primeiro: o substituto e um link curto (link.amazon), que nao
  // casa no host da Amazon e por isso escapa intocado da troca de tag abaixo —
  // preservando a tag que ja vem embutida nele.
  const msg = comLinksDoGrupo(String(mensagem ?? ''), jid);
  let tag = null;
  // Envio nunca pode cair por causa de rastreio: falha aqui deixa a mensagem
  // com a tag padrao (comissao na conta principal), nunca mensagem nao enviada.
  try { tag = tagAmazonDoGrupo(jid, tenantAtual()); }
  catch (e) { console.log('[TAG-GRUPO] Nao deu para ler o mapa:', e.message); return msg; }
  if (!tag) return msg;
  try {
    return msg.replace(/https?:\/\/[^\s`"'<>]+/g, (u) => {
      // A URL no texto pode terminar em pontuacao da frase; devolver o sufixo
      // evita comer o ponto final ao reescrever.
      const m = u.match(/[).,;!?]+$/);
      const sufixo = m ? m[0] : '';
      const limpa = sufixo ? u.slice(0, -sufixo.length) : u;
      return trocarTagAmazon(limpa, tag) + sufixo;
    });
  } catch (e) {
    console.log('[TAG-GRUPO] Falha ao reescrever links:', e.message);
    return msg;
  }
}

/**
 * Preview do card com a mesma troca de tag. O card e clicavel e carrega a
 * propria URL: sem isso, o texto sairia com a tag do grupo e o card levaria o
 * clique para a tag antiga.
 */
export function previewComTagDoGrupo(preview, jid) {
  if (!preview) return preview;
  try {
    // Mesmas duas etapas do texto, na mesma ordem: link fixo e depois tag.
    const canonica = trocarTagAmazon(comLinksDoGrupo(String(preview['canonical-url'] || ''), jid),
                                     tagAmazonDoGrupo(jid, tenantAtual()));
    const casada   = trocarTagAmazon(comLinksDoGrupo(String(preview['matched-text'] || ''), jid),
                                     tagAmazonDoGrupo(jid, tenantAtual()));
    if (canonica === preview['canonical-url'] && casada === preview['matched-text']) return preview;
    return { ...preview, 'canonical-url': canonica, 'matched-text': casada };
  } catch (e) {
    console.log('[TAG-GRUPO] Falha ao reescrever o preview:', e.message);
    return preview;
  }
}

// ── MONITORAMENTO POR GRUPO ───────────────────────────────────────────────
// Cada grupo-fonte precisa de um cadastro dizendo QUAIS lojas capturar e EM QUE
// janela. Sem cadastro o grupo nao captura nada — marcar como fonte passa a ser
// so metade da configuracao.
//
// A janela e restrita ao mesmo dia (inicio < fim); horarios e dia da semana sao
// avaliados no fuso de Sao Paulo, nao no do servidor.

export const LOJAS_MONITORAVEIS = ['Amazon', 'Shopee', 'Magazine Luiza', 'Mercado Livre'];
const TZ_SP = 'America/Sao_Paulo';

function minutosAgoraSP(d = new Date()) {
  const s = d.toLocaleString('en-GB', { timeZone: TZ_SP, hour12: false, hour: '2-digit', minute: '2-digit' });
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

function diaSemanaSP(d = new Date()) {
  const s = d.toLocaleDateString('en-US', { timeZone: TZ_SP, weekday: 'short' });
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(s);
}

function paraMinutos(hhmm, padrao) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return padrao;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return padrao;
  return h * 60 + min;
}

// ── JANELA DE PUBLICACAO DOS CUPONS ───────────────────────────────────────
// Mesma mecanica da janela por grupo da aba Grupos, mas global: vale para todo
// cupom que o gate de auto-envio liberar.

export function janelaCupom() {
  return { ...CFG_PADRAO.janelaCupom, ...(E().cfg.janelaCupom || {}) };
}

export function salvarJanelaCupom(dados = {}) {
  const atual = janelaCupom();
  const nova = {
    inicio: dados.inicio !== undefined ? String(dados.inicio) : atual.inicio,
    fim:    dados.fim    !== undefined ? String(dados.fim)    : atual.fim,
    dias:   dados.dias === 'uteis' ? 'uteis' : (dados.dias === 'todos' ? 'todos' : atual.dias),
    intervaloSeg: dados.intervaloSeg !== undefined
      ? Math.max(0, Math.min(3600, Number(dados.intervaloSeg) || 0))
      : atual.intervaloSeg,
  };
  // Horario invalido cairia no padrao do paraMinutos e o operador nunca saberia
  // por que a janela nao mudou — melhor recusar na hora de gravar.
  if (paraMinutos(nova.inicio, null) === null) throw new Error('horario inicial invalido (use HH:MM)');
  if (paraMinutos(nova.fim, null) === null)    throw new Error('horario final invalido (use HH:MM)');
  salvarRadarConfig({ janelaCupom: nova });
  return nova;
}

/** { ok, motivo } — o motivo aparece no veredito do gate, no card da fila. */
export function dentroDaJanelaCupom(quando = new Date()) {
  const j = janelaCupom();
  if (j.dias === 'uteis') {
    const dia = diaSemanaSP(quando);
    if (dia === 0 || dia === 6) return { ok: false, motivo: 'fora da janela (so dias uteis)' };
  }
  const agora  = minutosAgoraSP(quando);
  const inicio = paraMinutos(j.inicio, 8 * 60);
  const fim    = paraMinutos(j.fim, 21 * 60);
  // Janela que vira a meia-noite (ex: 20:00-02:00) e um intervalo unico partido
  // em dois pedacos do dia, nao um erro de digitacao.
  const dentro = inicio <= fim
    ? (agora >= inicio && agora < fim)
    : (agora >= inicio || agora < fim);
  if (!dentro) return { ok: false, motivo: `fora da janela ${j.inicio}-${j.fim} SP` };
  return { ok: true, motivo: 'dentro da janela' };
}

// ── ESPACAMENTO ENTRE GRUPOS ──────────────────────────────────────────────
// Distinto do intervaloSeg da janela de cupons: aquele separa DUAS PUBLICACOES
// diferentes; este separa o mesmo conteudo saindo de um grupo para o proximo.
// Rajada identica em varios grupos no mesmo segundo e o padrao que o WhatsApp
// usa para identificar automacao — por isso a pausa e aleatoria dentro da faixa,
// e nao um valor fixo que se repete a cada envio.

export function espacamentoGrupos() {
  const e = { ...CFG_PADRAO.espacamentoGrupos, ...(E().cfg.espacamentoGrupos || {}) };
  let min = Number(e.minSeg);
  let max = Number(e.maxSeg);
  if (!Number.isFinite(min) || min < 0) min = CFG_PADRAO.espacamentoGrupos.minSeg;
  if (!Number.isFinite(max) || max < 0) max = CFG_PADRAO.espacamentoGrupos.maxSeg;
  if (max < min) max = min;
  return { minSeg: min, maxSeg: max };
}

export function salvarEspacamentoGrupos(dados = {}) {
  const atual = espacamentoGrupos();
  const lim = v => Math.max(0, Math.min(600, Number(v) || 0));
  const min = dados.minSeg !== undefined ? lim(dados.minSeg) : atual.minSeg;
  const max = dados.maxSeg !== undefined ? lim(dados.maxSeg) : atual.maxSeg;
  // Faixa invertida sairia como pausa negativa (= zero) e o operador acharia
  // que salvou um espacamento maior justo quando tirou o espacamento todo.
  if (max < min) throw new Error('o maximo nao pode ser menor que o minimo');
  const nova = { minSeg: min, maxSeg: max };
  salvarRadarConfig({ espacamentoGrupos: nova });
  return nova;
}

/** Pausa em ms para o proximo grupo — sorteada dentro da faixa configurada. */
export function msEntreGrupos() {
  const { minSeg, maxSeg } = espacamentoGrupos();
  return Math.round((minSeg + Math.random() * (maxSeg - minSeg)) * 1000);
}

// ── INTERVALO ENTRE PUBLICACOES ───────────────────────────────────────────
// O marcapasso da operacao inteira: auto-envio, aprovacao no bot, aprovacao no
// painel e monitor de precos passam todos pelo mesmo portao. Sem ele, tres
// grupos-fonte capturando ao mesmo tempo viram tres despachos concorrentes e o
// grupo recebe as tres mensagens no mesmo segundo.
// minSeg = 0 desliga o portao (volta ao comportamento antigo).

export function intervaloPublicacoes() {
  const e = { ...CFG_PADRAO.intervaloPublicacoes, ...(E().cfg.intervaloPublicacoes || {}) };
  let min = Number(e.minSeg);
  let max = Number(e.maxSeg);
  if (!Number.isFinite(min) || min < 0) min = CFG_PADRAO.intervaloPublicacoes.minSeg;
  if (!Number.isFinite(max) || max < 0) max = CFG_PADRAO.intervaloPublicacoes.maxSeg;
  if (max < min) max = min;
  return { minSeg: min, maxSeg: max };
}

export function salvarIntervaloPublicacoes(dados = {}) {
  const atual = intervaloPublicacoes();
  const lim = v => Math.max(0, Math.min(1800, Number(v) || 0));
  const min = dados.minSeg !== undefined ? lim(dados.minSeg) : atual.minSeg;
  const max = dados.maxSeg !== undefined ? lim(dados.maxSeg) : atual.maxSeg;
  if (max < min) throw new Error('o maximo nao pode ser menor que o minimo');
  const nova = { minSeg: min, maxSeg: max };
  salvarRadarConfig({ intervaloPublicacoes: nova });
  return nova;
}

/** Espera em ms ate a proxima publicacao poder sair — sorteada na faixa. */
export function msEntrePublicacoes() {
  const { minSeg, maxSeg } = intervaloPublicacoes();
  if (!maxSeg) return 0;
  return Math.round((minSeg + Math.random() * (maxSeg - minSeg)) * 1000);
}

// ── ESCALA DE NUMEROS DO TSP ──────────────────────────────────────────────
// Turnos fixos por faixa de horario. A rotacao existe para o padrao de disparo
// nao ficar concentrado num numero so; por isso alterna em blocos, e nao a cada
// mensagem — duas mensagens seguidas no mesmo grupo saindo de numeros
// diferentes chama mais atencao do que uma sequencia coerente.

export function turnosTsp() {
  const t = E().cfg.turnosTsp || {};
  return { ativo: !!t.ativo, turnos: Array.isArray(t.turnos) ? t.turnos : [] };
}

export function salvarTurnosTsp(dados = {}) {
  const atual = turnosTsp();
  const lista = (Array.isArray(dados.turnos) ? dados.turnos : atual.turnos).map(t => {
    if (paraMinutos(t.inicio, null) === null) throw new Error('turno com horario inicial invalido: ' + t.inicio);
    if (paraMinutos(t.fim, null) === null)    throw new Error('turno com horario final invalido: ' + t.fim);
    if (!t.conta) throw new Error('turno sem conta definida');
    return { inicio: String(t.inicio), fim: String(t.fim), conta: String(t.conta) };
  });
  const nova = { ativo: dados.ativo !== undefined ? !!dados.ativo : atual.ativo, turnos: lista };
  salvarRadarConfig({ turnosTsp: nova });
  return nova;
}

/** Qual conta dispara agora. Sempre devolve algo — 'principal' e o fallback. */
export function contaDoTurno(quando = new Date()) {
  const { ativo, turnos } = turnosTsp();
  if (!ativo || !turnos.length) return 'principal';
  const agora = minutosAgoraSP(quando);
  for (const t of turnos) {
    const ini = paraMinutos(t.inicio, 0);
    const fim = paraMinutos(t.fim, 24 * 60);
    // Turno que vira a meia-noite (22:00-06:00) e um bloco unico partido em dois.
    const dentro = ini <= fim ? (agora >= ini && agora < fim) : (agora >= ini || agora < fim);
    if (dentro) return t.conta;
  }
  return 'principal';
}

// ── NUMERO FIXO POR GRUPO DE DESTINO ──────────────────────────────────────
// A escala de turnos acima resolve "quem dispara AGORA". Isto resolve "quem
// dispara NESTE GRUPO", que e a pergunta que importa para dividir carga: o
// limite pratico de um numero e quantos grupos ele alimenta, nao quantas horas
// ele fica de plantao. Os dois convivem — a atribuicao por grupo tem
// precedencia, e o que nao estiver atribuido continua seguindo o turno.

export function numerosGrupo() {
  const n = E().cfg.numerosGrupo || {};
  const mapa = (n.mapa && typeof n.mapa === 'object' && !Array.isArray(n.mapa)) ? n.mapa : {};
  return { ativo: !!n.ativo, mapa };
}

/**
 * Grava o mapa inteiro (substitui, nao mescla): a tela manda o estado completo,
 * e mesclar impediria de DESATRIBUIR um grupo. Entrada com jid invalido ou
 * conta vazia e descartada em silencio — conta vazia e justamente como a tela
 * diz "este grupo volta a seguir o turno".
 */
export function salvarNumerosGrupo(dados = {}) {
  const atual = numerosGrupo();
  let mapa = atual.mapa;
  if (dados.mapa && typeof dados.mapa === 'object' && !Array.isArray(dados.mapa)) {
    mapa = {};
    for (const [jid, conta] of Object.entries(dados.mapa)) {
      if (!RE_JID_GRUPO_MKT.test(String(jid || ''))) continue;
      const c = String(conta || '').trim();
      if (!c) continue;
      if (!/^[a-z0-9_-]{2,24}$/i.test(c)) throw new Error('apelido de conta invalido: ' + c);
      mapa[jid] = c;
    }
  }
  const nova = { ativo: dados.ativo !== undefined ? !!dados.ativo : atual.ativo, mapa };
  salvarRadarConfig({ numerosGrupo: nova });
  return nova;
}

/** Tira uma conta do mapa inteiro. Usado quando a conta e excluida no painel. */
export function removerContaDosGrupos(apelido) {
  const alvo = String(apelido || '').trim();
  if (!alvo) return 0;
  const { ativo, mapa } = numerosGrupo();
  const limpo = {}; let removidos = 0;
  for (const [jid, c] of Object.entries(mapa)) {
    if (c === alvo) { removidos++; continue; }
    limpo[jid] = c;
  }
  if (removidos) salvarRadarConfig({ numerosGrupo: { ativo, mapa: limpo } });
  return removidos;
}

/**
 * Quem dispara neste grupo. Ordem: atribuicao fixa -> turno -> 'principal'.
 * Sempre devolve algo: a mensagem nunca deixa de sair por causa desta camada.
 */
export function contaDoGrupo(jid, quando = new Date()) {
  const { ativo, mapa } = numerosGrupo();
  if (ativo) {
    const c = mapa[String(jid || '')];
    if (c) return c;
  }
  return contaDoTurno(quando);
}

/**
 * Grupos de destino sem numero atribuido — os "orfaos". Com a atribuicao
 * desligada nao existe orfao: todo mundo segue o turno, que e o comportamento
 * historico e nao tem buraco.
 */
export function gruposOrfaos(destinos = []) {
  const { ativo, mapa } = numerosGrupo();
  if (!ativo) return [];
  return [...new Set(destinos)].filter(j => !mapa[j]);
}

/** Quantos grupos cada numero carrega. Chave null = sem atribuicao. */
export function cargaPorNumero(destinos = []) {
  const { mapa } = numerosGrupo();
  const carga = new Map();
  for (const j of [...new Set(destinos)]) {
    const c = mapa[j] || null;
    carga.set(c, (carga.get(c) || 0) + 1);
  }
  return [...carga.entries()].map(([conta, grupos]) => ({ conta, grupos }))
    .sort((a, b) => b.grupos - a.grupos);
}

export function listarMonitor() { return E().cfg.monitor || {}; }

export function monitorDoGrupo(jid) { return (E().cfg.monitor || {})[jid] || null; }

// Um grupo pode ter VARIAS janelas de captura no mesmo dia (ex: 08:00-08:30,
// 11:00-11:30, 12:30-14:00). Serve para espalhar o volume de mensagens em vez
// de despejar tudo num bloco continuo, que faz gente sair do grupo.
// O par inicio/fim antigo continua aceito na entrada e sempre sai preenchido na
// saida (primeira janela), para nada que le o formato velho quebrar.
const HORA_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function normalizarJanelas(dados, anterior) {
  let brutas = null;
  if (Array.isArray(dados.janelas)) brutas = dados.janelas;
  else if (dados.inicio !== undefined || dados.fim !== undefined)
    brutas = [{ inicio: dados.inicio, fim: dados.fim }];
  else brutas = anterior.janelas
    || (anterior.inicio ? [{ inicio: anterior.inicio, fim: anterior.fim }] : null);

  const limpas = [];
  for (const j of (brutas || [])) {
    const ini = String(j?.inicio ?? '').trim();
    const fim = String(j?.fim ?? '').trim();
    if (!HORA_RE.test(ini) || !HORA_RE.test(fim)) continue;
    if (ini === fim) continue;                       // janela de duracao zero
    limpas.push({ inicio: ini, fim });
  }
  if (!limpas.length) limpas.push({ inicio: '00:00', fim: '23:59' });

  // Ordena e funde sobreposicoes: duas janelas encavaladas viram uma so, para o
  // painel nao mostrar faixa duplicada. Janela que vira a meia-noite fica fora
  // da fusao, porque nao e comparavel na mesma reta de minutos.
  const min = h => paraMinutos(h, 0);
  const viram = limpas.filter(j => min(j.inicio) > min(j.fim));
  const retas = limpas.filter(j => min(j.inicio) <= min(j.fim))
    .sort((a, b) => min(a.inicio) - min(b.inicio));
  const fundidas = [];
  for (const j of retas) {
    const ultima = fundidas[fundidas.length - 1];
    if (ultima && min(j.inicio) <= min(ultima.fim)) {
      if (min(j.fim) > min(ultima.fim)) ultima.fim = j.fim;
    } else fundidas.push({ ...j });
  }
  return [...fundidas, ...viram].slice(0, 12);
}

export function salvarMonitor(jid, dados = {}) {
  if (!jid) return null;
  if (!E().cfg.monitor) E().cfg.monitor = {};
  const anterior = E().cfg.monitor[jid] || {};

  const lojas = Array.isArray(dados.lojas)
    ? dados.lojas.filter(l => LOJAS_MONITORAVEIS.includes(l))
    : (anterior.lojas || []);

  const janelas = normalizarJanelas(dados, anterior);

  E().cfg.monitor[jid] = {
    jid,
    lojas,
    janelas,
    // Espelho da primeira janela: compatibilidade com leitores do formato antigo.
    inicio: janelas[0].inicio,
    fim:    janelas[0].fim,
    dias:   dados.dias === 'uteis' ? 'uteis' : (dados.dias === 'todos' ? 'todos' : (anterior.dias || 'todos')),
    ativo:  dados.ativo !== undefined ? !!dados.ativo : (anterior.ativo !== false),
    atualizadoEm: new Date().toISOString(),
  };
  salvarRadarConfig({ monitor: E().cfg.monitor });
  return E().cfg.monitor[jid];
}

// Cadastro salvo antes das multiplas janelas so tem inicio/fim: le como uma
// janela unica em vez de exigir migracao do arquivo.
export function janelasDoMonitor(cfg) {
  if (Array.isArray(cfg?.janelas) && cfg.janelas.length) return cfg.janelas;
  return [{ inicio: cfg?.inicio || '00:00', fim: cfg?.fim || '23:59' }];
}

export function removerMonitor(jid) {
  if (!E().cfg.monitor?.[jid]) return false;
  delete E().cfg.monitor[jid];
  salvarRadarConfig({ monitor: E().cfg.monitor });
  return true;
}

/**
 * Decide se um grupo pode capturar uma loja neste instante.
 * Devolve { ok, motivo } — o motivo alimenta o log, para um silencio no radar
 * sempre ter explicacao.
 */
/**
 * Tres estados, nao dois:
 *   'nao'     nem le nem dispara — o grupo ou a loja estao desligados por decisao
 *   'leitura' le preco e alimenta a serie, mas NAO dispara — so razao TEMPORAL
 *   'disparo' o caminho completo de sempre
 *
 * A separacao existe porque a janela protege o DISPARO, nao a leitura: o grupo
 * posta o dia inteiro e as janelas cobrem entre 22% e 50% do dia, entao o que
 * era jogado fora era justamente o volume que enche a serie de precos.
 *
 * Grupo sem cadastro, desativado ou com a loja desmarcada continua bloqueio
 * total — senao a tela de configuracao deixa de significar o que diz.
 *
 * `ok` mantem exatamente a semantica anterior (true so no disparo), para os
 * pontos de chamada que ainda nao olham `modo` nao mudarem de comportamento.
 */
export function podeCapturar(jid, loja, quando = new Date()) {
  const nao = (motivo) => ({ ok: false, modo: 'nao', motivo });
  const cfg = monitorDoGrupo(jid);
  if (!cfg)             return nao('grupo sem cadastro de monitoramento');
  if (cfg.ativo === false) return nao('monitoramento desativado neste grupo');
  if (!cfg.lojas?.length)  return nao('nenhuma loja selecionada');
  if (!cfg.lojas.includes(loja)) return nao(loja + ' nao monitorada neste grupo');

  const dia = diaSemanaSP(quando);
  if (cfg.dias === 'uteis' && (dia === 0 || dia === 6)) {
    return { ok: false, modo: 'leitura', motivo: 'fora dos dias uteis' };
  }

  const agora   = minutosAgoraSP(quando);
  const janelas = janelasDoMonitor(cfg);
  for (const j of janelas) {
    const ini = paraMinutos(j.inicio, 0);
    const fim = paraMinutos(j.fim, 23 * 60 + 59);
    // Janela que vira a meia-noite (22:00-02:00) e um bloco unico partido em dois.
    const dentro = ini <= fim ? (agora >= ini && agora <= fim) : (agora >= ini || agora <= fim);
    if (dentro) return { ok: true, modo: 'disparo', motivo: 'dentro da janela ' + j.inicio + '-' + j.fim };
  }
  const hhmm = String(Math.floor(agora / 60)).padStart(2, '0') + ':' + String(agora % 60).padStart(2, '0');
  return { ok: false, modo: 'leitura', motivo: 'fora das janelas ' +
    janelas.map(j => j.inicio + '-' + j.fim).join(', ') + ' (agora ' + hhmm + ' SP)' };
}

// ── FREIO DA LEITURA FORA DA JANELA ─────────────────────────────────────────
// Ler 24h nao gasta cota no ML (e leitura de pagina), mas leitura sem freio e o
// padrao que rende bloqueio de IP; na Amazon a Creators API tem cota de verdade.
// Um grupo que reposta o mesmo link 40 vezes numa madrugada viraria 40
// requisicoes para zero informacao nova, porque a serie guarda o menor preco do
// DIA — o segundo ponto do mesmo dia quase nunca muda a conta.
//
// Em memoria de proposito: perder o freio num restart custa uma releitura a
// mais por produto, e nao vale um arquivo em disco para isso.
const _ultimaLeitura = new Map();   // 'loja:id' -> ts
const _leiturasPorHora = new Map(); // 'loja:YYYY-MM-DDTHH' -> n

export function leituraForaJanelaAtiva() {
  return E().cfg.leituraForaJanela !== false;
}
export function leituraTtlHoras() {
  const h = Number(E().cfg.leituraTtlHoras);
  return isFinite(h) && h > 0 ? h : 6;
}
export function leituraTetoHora() {
  const n = Number(E().cfg.leituraTetoHora);
  return isFinite(n) && n > 0 ? n : 120;
}

/** Vale a pena gastar uma requisicao lendo este produto agora? */
export function podeLerPreco(p) {
  const k = chaveDedupProduto(p);
  if (!k) return { ok: false, motivo: 'sem identidade de produto' };

  const ant = _ultimaLeitura.get(k);
  if (ant && Date.now() - ant < leituraTtlHoras() * 3600e3) {
    return { ok: false, motivo: 'lido ha menos de ' + leituraTtlHoras() + 'h' };
  }

  const loja = String(p.loja || 'outros');
  const hora = new Date().toISOString().slice(0, 13);
  const kh = loja + ':' + hora;
  const usadas = _leiturasPorHora.get(kh) || 0;
  if (usadas >= leituraTetoHora()) {
    return { ok: false, motivo: 'teto de ' + leituraTetoHora() + ' leitura(s)/h em ' + loja };
  }
  return { ok: true };
}

/** Marca a leitura consumida. NUNCA toca no dedup de divulgacao. */
export function registrarLeitura(p) {
  const k = chaveDedupProduto(p);
  if (!k) return;
  _ultimaLeitura.set(k, Date.now());
  const kh = String(p.loja || 'outros') + ':' + new Date().toISOString().slice(0, 13);
  _leiturasPorHora.set(kh, (_leiturasPorHora.get(kh) || 0) + 1);

  // Limpeza barata: so quando o mapa cresce, e so o que ja venceu.
  if (_ultimaLeitura.size > 5000) {
    const corte = Date.now() - leituraTtlHoras() * 3600e3;
    for (const [kk, ts] of _ultimaLeitura) if (ts < corte) _ultimaLeitura.delete(kk);
  }
  if (_leiturasPorHora.size > 200) {
    for (const kk of _leiturasPorHora.keys()) if (!kk.endsWith(new Date().toISOString().slice(0, 13))) _leiturasPorHora.delete(kk);
  }
}

/**
 * Garante cadastro para todo grupo marcado como fonte. Sem isto, ativar a regra
 * "sem cadastro nao captura" desligaria em silencio os grupos ja configurados.
 * O cadastro semeado e permissivo e fica visivel no painel para ajuste.
 */
export function semearMonitorDasFontes() {
  const fontes = radarFontes();
  let novos = 0;
  for (const jid of fontes) {
    if (monitorDoGrupo(jid)) continue;
    salvarMonitor(jid, { lojas: [...LOJAS_MONITORAVEIS], janelas: [{ inicio: '00:00', fim: '23:59' }], dias: 'todos', ativo: true });
    novos++;
  }
  if (novos) console.log('[MONITOR] ' + novos + ' grupo(s) fonte receberam cadastro inicial (todas as lojas, 24h).');
  return novos;
}

// ── DEDUPLICACAO ──────────────────────────────────────────────────────────
// Persiste em disco para nao repostar o mesmo ASIN depois de um restart.

function carregarVistos() {
  try {
    if (existsSync(cT('radar_vistos.json'))) E().vistos = JSON.parse(readFileSync(cT('radar_vistos.json'), 'utf-8'));
  } catch (e) { E().vistos = {}; }
}
function salvarVistos() {
  try {
    const limite = Date.now() - horasDedup() * 3600e3;
    for (const k of Object.keys(E().vistos)) if (E().vistos[k].ts < limite) delete E().vistos[k];
    writeFileSync(cT('radar_vistos.json'), JSON.stringify(E().vistos), 'utf-8');
  } catch (e) {}
}
carregarVistos();

// Horas de janela do dedup. Configuravel na aba Configuracoes do painel
// (POST /mkt/config -> dedupHoras). O 24 aqui e so o piso de seguranca para
// config corrompida — o valor de verdade nasce em CFG_PADRAO e vive no
// radar_config.json de cada tenant.
export function horasDedup() {
  const h = Number(E().cfg.dedupHoras);
  return isFinite(h) && h > 0 ? h : 24;
}

// Piso de desconto do radar automatico, tambem vindo da config.
export function descontoMinimoRadar() {
  const d = Number(E().cfg.descontoMinimo);
  return isFinite(d) && d >= 0 ? d : 5;
}

// Identidade estavel do produto para o dedup. Antes a chave era o ASIN cru, o
// que so funcionava para Amazon — ML, Shopee, Magalu e Awin ficavam sem dedup
// nenhum e o mesmo produto postado em tres grupos-fonte saia tres vezes.
// A chave e prefixada pela loja porque itemId da Shopee e codigo da Magalu sao
// numericos e podem colidir entre si.
export function chaveDedupProduto(p) {
  if (!p) return null;
  const loja = normalizarTexto(p.loja) || 'outros';
  const id = p.asin || p.itemId || p.codigo || p.id
          || (p.link ? String(p.link).split('?')[0] : '');
  const idn = String(id || '').trim().toLowerCase();
  return idn ? loja + ':' + idn : null;
}

export function jaDivulgado(p) {
  const k = chaveDedupProduto(p);
  if (!k) return false;               // sem identidade nao da para dedupar
  const ant = E().vistos[k];
  if (!ant) return false;
  if (Date.now() - ant.ts > horasDedup() * 3600e3) return false;
  // Se caiu mais de 5% desde a ultima vez, vale repostar
  if (ant.preco && p.preco && p.preco < ant.preco * 0.95) return false;
  return true;
}
export function registrarVisto(p) {
  const k = chaveDedupProduto(p);
  if (!k) return;
  E().vistos[k] = { preco: p.preco ?? null, ts: Date.now(), loja: p.loja || null };
  salvarVistos();
}

// ── BASE DE CUPONS ────────────────────────────────────────────────────────
// Alimentada pelo mesmo ponto que registra a deduplicacao no server.js: todo
// cupom capturado (Telegram ou WhatsApp) entra aqui com os campos que a IA ja
// extrai. Serve para aplicar o desconto sobre o preco cheio que a Creators API
// devolve, que e sempre o preco de tabela — a API nao conhece cupom.
//
// Validade: 2 dias a partir da captura, salvo se o registro for editado a mao
// via endpoint. Flag 'ativo' permite desligar um cupom sem apagar o historico.

const CUPOM_VALIDADE_PADRAO_MS = 24 * 3600e3;


function normalizarTexto(s) {
  return (s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/^outro:\s*/, '')
    .replace(/[^a-z0-9]/g, '');
}

// Mesma logica de chave do dedup do server.js, para os dois lados baterem.
export function chaveCupom(loja, codigo) {
  const l = normalizarTexto(loja) || 'outros';
  const c = normalizarTexto(codigo);
  return c ? `${l}:${c}` : null;
}

export function carregarCuponsBase() {
  try {
    if (existsSync(cT('cupons_base.json'))) {
      E().cupons = JSON.parse(readFileSync(cT('cupons_base.json'), 'utf-8'));
      // NAO recalcular validade aqui. Existiu uma migracao de 48h para 24h que
      // truncava toda validadeAte maior que capturadoEm + 24h. Como rodava em
      // TODO boot e nao distinguia TTL padrao de prazo real, ela destruia a
      // validade verdadeira: cupom lido da conta do ML com prazo ate domingo
      // voltava para captura+24h a cada reinicio, e o sync passava a trata-lo
      // como vencido. O prazo real vem da conta do ML (expiration_date, texto do
      // card ou EXPIRED_ACTION do input-code) e e a unica fonte que manda.
      console.log('[CUPONS] Base carregada — ' + Object.keys(E().cupons).length + ' cupom(ns).');
      // Um redeploy pode acontecer horas depois do vencimento: alinhar o estado
      // logo na carga evita que o painel abra mostrando morto com toggle ligado.
      desativarExpirados();
    }
  } catch (e) { console.log('[CUPONS] Erro ao carregar base:', e.message); E().cupons = {}; }
  return E().cupons;
}

function salvarCuponsBase() {
  try {
    // Purga o que venceu ha mais de 7 dias para o arquivo nao crescer sem fim.
    const corte = Date.now() - 7 * 24 * 3600e3;
    for (const k of Object.keys(E().cupons)) {
      if (new Date(E().cupons[k].validadeAte).getTime() < corte) delete E().cupons[k];
    }
    writeFileSync(cT('cupons_base.json'), JSON.stringify(E().cupons, null, 2), 'utf-8');
    agendarPush(pT('cupons_base.json'));
  } catch (e) { console.log('[CUPONS] Erro ao salvar base:', e.message); }
}

/**
 * Grava (ou atualiza) um cupom na base a partir do objeto que a IA extraiu.
 * Cupom sem codigo nao entra: sem codigo nao ha o que aplicar no checkout.
 */
export function registrarCupomBase(c) {
  const chave = chaveCupom(c?.loja, c?.codigo);
  if (!chave) return null;
  const agora = Date.now();
  const anterior = E().cupons[chave];
  // Momento real da captura: o declarado pela fonte, se confiavel, senao agora.
  // Nunca no futuro — data torta de fonte externa nao pode esticar validade.
  const declarada = Date.parse(c?.capturadoEm || '');
  const capturaMs = Number.isFinite(declarada) && declarada <= agora ? declarada : agora;

  const reg = {
    chave,
    loja: c.loja || null,
    codigo: c.codigo,
    tipo: c.tipo === 'reais' ? 'reais' : 'pct',
    valor: Number(c.valor) || 0,
    minimo: c.minimo === null || c.minimo === undefined ? null : Number(c.minimo),
    limite: tetoOuNulo(c.limite),
    // 'maximo' e o teto do PRODUTO/PEDIDO elegivel ("15% em produtos ate R$700"),
    // coisa diferente de 'limite', que e o teto do DESCONTO ("15%, ate R$60").
    // Confundir os dois faz o cupom ser anunciado para uma faixa de preco em que
    // ele nem se aplica.
    // Campo vazio no painel chega como 0/'': teto zero nao existe, e ausencia.
    maximo: tetoOuNulo(c.maximo),
    // Nota do operador sobrevive a recaptura. Antes qualquer reaparicao do cupom
    // num grupo apagava a anotacao — inclusive a que explicava por que ele tinha
    // sido desativado, deixando o registro sem historia.
    observacao: c.observacao !== undefined ? c.observacao : (anterior?.observacao ?? null),
    // Data da PUBLICACAO quando a fonte informa (Telegram passa msg.date). Sem
    // isto, uma mensagem lida com atraso — backlog de reconexao — registrava a
    // captura no momento da leitura e o TTL de 24h nascia inteiro de novo.
    capturadoEm: anterior?.capturadoEm || new Date(capturaMs).toISOString(),
    atualizadoEm: new Date(agora).toISOString(),
    // Quando a fonte declara a expiracao real (o ML publica expiration_date em
    // cada cupom da conta), ela vence o padrao de 24h — que existe so para
    // cupom capturado de grupo, onde nao ha prazo confiavel.
    validadeAte: (() => {
      if (c.validadeAte && !isNaN(new Date(c.validadeAte))) return new Date(c.validadeAte).toISOString();
      // Sem prazo declarado, o padrao de 24h NAO pode encurtar um prazo real ja
      // conhecido. O padrao existe para cupom de grupo, onde nao ha prazo
      // confiavel; aplicado por cima da validade lida da conta do ML, matava em
      // 24h um cupom que valia ate domingo so porque ele reapareceu num canal.
      const anteriorMs = Date.parse(anterior?.validadeAte || '');
      const padraoMs = capturaMs + CUPOM_VALIDADE_PADRAO_MS;
      return new Date(anteriorMs > padraoMs ? anteriorMs : padraoMs).toISOString();
    })(),
    // Reaparecer no grupo nao deve ressuscitar cupom que o operador desativou.
    ativo: anterior ? anterior.ativo !== false : true,
    // Id da campanha do ML, aprendido ao casar com o cupom que a pagina do
    // produto anuncia. Precisa sobreviver a recaptura: sem isso, o cupom
    // reaparecer num grupo apagaria o vinculo e o casamento voltaria a ser
    // por (tipo, valor), que e ambiguo quando ha dois cupons do mesmo valor.
    idCampanhaLoja: c.idCampanhaLoja || anterior?.idCampanhaLoja || null,
    // Marca que o cupom ja foi visto (ou aceito) na conta da loja. Precisa
    // sobreviver a recaptura: sem isso o sync do ML trata todo cupom conhecido
    // como "nunca ativado" e nunca desativa nada.
    confirmadoNoMl: c.confirmadoNoMl === true || anterior?.confirmadoNoMl === true,
    // Desfecho da insercao MANUAL na conta do ML, marcado pelo operador no bot
    // (/inserir): 'inserido' | 'recusado' (vencido/esgotado) | 'ignorado'
    // (pulado). Sobrevive a recaptura: um cupom ja resolvido nao pode voltar
    // para a lista de insercao so porque reapareceu num canal.
    insercaoMl: c.insercaoMl !== undefined ? c.insercaoMl : (anterior?.insercaoMl ?? null),
    // Cupom que so vale numa selecao fechada de produtos (linha especifica,
    // marca, itens escolhidos pelo vendedor). Nao pode entrar em oferta
    // generica: o desconto anunciado simplesmente nao existiria no checkout do
    // produto errado, e a mensagem vira reclamacao. Sobrevive a recaptura pelo
    // mesmo motivo do 'ativo': reaparecer num grupo nao devolve o cupom ao uso
    // geral.
    restrito: c.restrito !== undefined ? c.restrito === true : (anterior?.restrito === true),
    // Momento em que o ML recusou novo resgate no "Inserir codigo" (esgotado,
    // vencido, inexistente). Enquanto preenchido, a leitura de "Meus cupons"
    // nao religa o cupom so porque ele segue na conta da operacao. Sobrevive a
    // recaptura pelo mesmo motivo do 'ativo'.
    recusadoMlEm: c.recusadoMlEm !== undefined ? c.recusadoMlEm : (anterior?.recusadoMlEm ?? null),
    // Registro criado so com o codigo (sem regra) para a extensao inserir na
    // conta do ML: oferta de grupo citou um cupom fora da base e fica segurada
    // ate a leitura de "Meus cupons" trazer percentual, minimo e teto (espera
    // do cupom citado, 20/12/2026). Valor 0, nunca gera desconto e fica fora
    // de toda publicacao; vira cupom normal quando a regra chega (valor > 0).
    provisorio: c.provisorio === true ? true
      : (Number(c.valor) > 0 ? false : anterior?.provisorio === true),
  };
  E().cupons[chave] = reg;
  salvarCuponsBase();
  console.log('[CUPONS] ' + (anterior ? 'Atualizado' : 'Novo') + ' — ' + reg.loja + ' ' + reg.codigo +
    ' ' + reg.valor + (reg.tipo === 'pct' ? '%' : ' R$'));
  return reg;
}

/** Cupom cuja validade ja passou. Data ilegivel conta como expirada. */
export function cupomExpirado(reg) {
  if (!reg) return true;
  const ms = new Date(reg.validadeAte).getTime();
  return !Number.isFinite(ms) || ms <= Date.now();
}

/**
 * Rebaixa para ativo:false todo cupom que ja venceu.
 *
 * cupomVigente() ja reprovava o expirado no calculo, mas o registro continuava
 * com ativo:true — o painel mostrava "expirado" ao lado de um interruptor
 * ligado, e um clique em "ativar todos" da loja ressuscitava o morto. Aqui o
 * estado passa a refletir a realidade: vencido e desligado, ponto. So grava
 * quando houve mudanca, para nao escrever o arquivo a cada listagem.
 */
export function desativarExpirados() {
  let n = 0;
  for (const reg of Object.values(E().cupons)) {
    if (reg.ativo === false) continue;
    if (!cupomExpirado(reg)) continue;
    reg.ativo = false;
    reg.atualizadoEm = new Date().toISOString();
    n++;
  }
  if (n) {
    console.log('[CUPONS] ' + n + ' cupom(ns) expirado(s) desativado(s) automaticamente.');
    salvarCuponsBase();
  }
  return n;
}

export function listarCuponsBase() {
  // Sincroniza antes de entregar: o painel e o feed publico leem daqui, e os
  // dois precisam ver o mesmo estado que o motor de disparo enxerga.
  desativarExpirados();
  return Object.values(E().cupons).sort((a, b) => (a.loja || '').localeCompare(b.loja || '', 'pt-BR'));
}

export function atualizarCupomBase(chave, campos = {}) {
  const reg = E().cupons[chave];
  if (!reg) return null;
  // Ativar cupom vencido e sempre erro do operador (ou de um clique em massa).
  // Recusar aqui, e nao so ignorar, para o painel poder dizer o porque — a
  // saida certa e estender a validade, nao ligar o interruptor.
  const esticaValidade = campos.validadeAte !== undefined
    && new Date(campos.validadeAte).getTime() > Date.now();
  if (campos.ativo === true && cupomExpirado(reg) && !esticaValidade) {
    throw new Error('cupom ' + (reg.codigo || chave) + ' esta expirado — ajuste a validade antes de ativar');
  }
  for (const k of ['ativo', 'valor', 'minimo', 'maximo', 'limite', 'tipo', 'validadeAte', 'observacao', 'idCampanhaLoja', 'confirmadoNoMl', 'restrito', 'insercaoMl', 'recusadoMlEm', 'provisorio']) {
    if (campos[k] !== undefined) reg[k] = (k === 'maximo' || k === 'limite') ? tetoOuNulo(campos[k]) : campos[k];
  }
  // Provisorio com regra lida (valor > 0) vira cupom normal.
  if (Number(reg.valor) > 0) reg.provisorio = false;
  // Religar explicitamente (operador no painel ou veredito bom do ML) limpa a
  // trava de recusa. Quem quer manter a trava manda recusadoMlEm junto.
  if (campos.ativo === true && campos.recusadoMlEm === undefined) reg.recusadoMlEm = null;
  // Mexer na validade nao pode deixar um vencido ligado por descuido.
  if (cupomExpirado(reg)) reg.ativo = false;
  reg.atualizadoEm = new Date().toISOString();
  salvarCuponsBase();
  return reg;
}

/**
 * Cupom que o ML recusou para novo resgate no "Inserir codigo" e ainda nao
 * voltou a ser aceito. A leitura de "Meus cupons" nao religa esse cupom.
 * CUPOM_ML_TRAVA_RECUSA=0 desliga a trava (comportamento antigo).
 */
/**
 * Cupom provisorio: so o codigo, sem regra, criado para a extensao inserir na
 * conta do ML enquanto a oferta que o citou espera (20/12/2026).
 */
export function cupomProvisorio(reg) {
  return !!reg && reg.provisorio === true;
}

export function cupomRecusadoPeloMl(reg) {
  if (process.env.CUPOM_ML_TRAVA_RECUSA === '0') return false;
  if (!reg?.recusadoMlEm) return false;
  return Number.isFinite(Date.parse(reg.recusadoMlEm));
}

export function removerCupomBase(chave) {
  if (!E().cupons[chave]) return false;
  delete E().cupons[chave];
  salvarCuponsBase();
  return true;
}

/** Liga ou desliga de uma vez todos os cupons de uma loja. */
export function definirAtivoPorLoja(loja, ativo) {
  const alvo = normalizarTexto(loja);
  let n = 0;
  for (const reg of Object.values(E().cupons)) {
    if (normalizarTexto(reg.loja) !== alvo) continue;
    // "Ativar todos" nunca ressuscita vencido: o clique em massa e atalho de
    // operacao, nao autorizacao para anunciar cupom que o checkout ja recusa.
    if (ativo === true && cupomExpirado(reg)) continue;
    if (reg.ativo === ativo) continue;
    reg.ativo = ativo;
    reg.atualizadoEm = new Date().toISOString();
    n++;
  }
  if (n) salvarCuponsBase();
  return n;
}

// Escolha automatica de cupom da base (melhorCupomAplicavel). Desligada: ver o
// comentario na funcao. Religar so com decisao explicita da operacao.
const CUPOM_AUTOMATICO = false;

/** Teto (maximo/limite): vazio, zero ou invalido = sem teto (null). */
function tetoOuNulo(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function cupomVigente(reg) {
  return !!reg && reg.ativo !== false && new Date(reg.validadeAte).getTime() > Date.now();
}

/** Cupom marcado como valido so numa selecao fechada de produtos. */
export function cupomRestrito(reg) {
  return !!reg && reg.restrito === true;
}

/**
 * Cupom que pode ser escolhido SOZINHO pelo sistema para uma oferta qualquer.
 *
 * Distincao central: cupomVigente() responde "esta valido?", esta responde
 * "posso usar sem alguem ter mandado?". O cupom restrito e vigente — entra
 * normalmente quando o operador vincula o codigo ao produto — mas fica fora de
 * toda escolha automatica e de toda vitrine generica de cupons da loja.
 */
export function cupomGeralDisponivel(reg) {
  return cupomVigente(reg) && !cupomRestrito(reg);
}

/**
 * Desconto em R$ que o cupom gera sobre um preco. 0 quando nao se aplica.
 * Tres regras distintas, que nao devem ser confundidas:
 *   minimo — piso do pedido para o cupom valer ("acima de R$ 79")
 *   maximo — teto do produto/pedido elegivel ("em produtos ate R$ 700")
 *   limite — teto do proprio desconto, so em cupom percentual ("ate R$ 60")
 */
export function calcularDesconto(reg, preco) {
  if (!reg || !preco || preco <= 0) return 0;
  if (reg.minimo != null && preco < reg.minimo) return 0;
  // Teto 0 = campo deixado em branco, nao "vale so ate R$ 0" (05/10: LOREAL20
  // gravado com maximo 0 saiu sem cupom no envio unico).
  if (Number(reg.maximo) > 0 && preco > Number(reg.maximo)) return 0;

  let d = reg.tipo === 'reais'
    ? (Number(reg.valor) || 0)
    : preco * (Number(reg.valor) || 0) / 100;

  if (reg.tipo === 'pct' && Number(reg.limite) > 0) d = Math.min(d, Number(reg.limite));
  // Desconto que cobre o preco inteiro e cadastro errado (minimo faltando):
  // o cupom nao se aplica, em vez de anunciar o produto por R$ 0,00.
  if (d >= preco) return 0;
  return d > 0 ? Math.round(d * 100) / 100 : 0;
}

/**
 * Melhor cupom vigente da loja que REALMENTE se aplica a este preco.
 *
 * Diferente de melhorCupom(), que so age quando a mensagem original citou cupom:
 * aqui quem pediu foi o operador, ao marcar a lista como "cupom automatico".
 * Entre varios aplicaveis vence o de maior desconto em reais.
 */
export function melhorCupomAplicavel(loja, preco) {
  // DESLIGADA (set/2026). Regra da operacao: cupom so entra quando foi
  // informado explicitamente na oferta monitorada (codigo citado no post) ou
  // sugerido pelo operador (vinculado ao produto no site/painel ou pelo bot).
  // Escolher sozinho um cupom da base para qualquer produto da loja anunciava
  // desconto que o produto nao tem — o GARIMPEI (ML, 30%) estava entrando em
  // tudo. A funcao continua exportada para os chamadores (vitrine 'auto',
  // Awin, monitor) caírem naturalmente em "sem cupom" ou no cupom vinculado.
  if (!CUPOM_AUTOMATICO) return null;
  const alvo = normalizarTexto(loja);
  let melhor = null, melhorDesc = 0;
  for (const reg of Object.values(E().cupons)) {
    // cupomGeralDisponivel e nao cupomVigente: escolha automatica nunca pode
    // cair num cupom de selecao fechada, que so vale nos produtos combinados.
    if (!cupomGeralDisponivel(reg)) continue;
    if (normalizarTexto(reg.loja) !== alvo) continue;
    const d = calcularDesconto(reg, preco);
    if (d > melhorDesc) { melhor = reg; melhorDesc = d; }
  }
  return melhor ? { reg: melhor, desconto: melhorDesc } : null;
}

/** Busca um cupom da base pelo par (loja, codigo). Usado pela vitrine. */
export function cupomPorCodigo(loja, codigo) {
  const k = chaveCupom(loja, codigo);
  return k ? (E().cupons[k] || null) : null;
}

// (removida a REGEX_CUPOM_GENERICO — ver o fim de melhorCupom())

/** Cupom vigente mais recente de uma loja, pela data de captura. */
export function ultimoCupomDaLoja(loja) {
  const alvo = normalizarTexto(loja);
  let recente = null;
  for (const reg of Object.values(E().cupons)) {
    if (!cupomGeralDisponivel(reg)) continue;
    if (normalizarTexto(reg.loja) !== alvo) continue;
    if (!recente || new Date(reg.capturadoEm) > new Date(recente.capturadoEm)) recente = reg;
  }
  return recente;
}

/**
 * Melhor cupom para (loja, preco), em duas etapas:
 *
 *   1. Codigo citado na mensagem — caminho preferencial. A base entra so para
 *      dar as regras (percentual, minimo, teto) que o texto raramente traz.
 *   2. Se a mensagem fala de cupom mas nao da o codigo ("resgate cupom do
 *      anuncio"), usa o ultimo cupom registrado para aquela loja.
 *
 * Fora esses dois casos nao aplica nada: cruzar um cupom qualquer com um produto
 * que nunca falou em cupom anunciaria um preco que nao existe no checkout.
 */
/**
 * O texto cita este codigo como PALAVRA INTEIRA?
 *
 * Antes a comparacao era por substring no texto sem espacos (normalizarTexto),
 * e um codigo casava dentro de frases e de outros codigos: em 04/11/2026 o post
 * "Use o cupom: *AQUITEMPROMO*" virou "useocupomaquitempromo", que contem
 * "cupomaqui" — e a TV TCL (#40936) saiu com CUPOMAQUI (R$ 500) em vez do
 * AQUITEMPROMO (R$ 300) que a fonte citou.
 *
 * Agora texto e codigo sao quebrados em palavras (espaco e pontuacao separam;
 * hifen, ponto, barra e sublinhado dentro da palavra sao ignorados, para
 * "MELI-10" casar com "MELI10" e links continuarem inteiros) e o codigo tem de
 * aparecer como sequencia exata de palavras. Vale para codigo de uma palavra e
 * para os "codigos" que sao frases ("10% DE DESCONTO NO CARRINHO").
 */
function palavrasDoTexto(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9\-_.\/]+/)
    .map(t => t.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
}
export function textoCitaCodigo(textoOriginal, codigo) {
  // Codigo que e palavra comum (DESCONTO, PROMO, FRETE...) so conta quando o
  // post o apresenta como codigo (19/11/2026): "cupom: DESCONTO", "código
  // DESCONTO" ou entre crases, em caixa alta. Antes qualquer "desconto" no
  // texto casava o cupom DESCONTO (25%, sem minimo) e o Jogo de Brocas Makita
  // saiu com 25% que o anuncio nao tinha.
  const codUp = String(codigo || '').replace(/^outro:\s*/i, '').trim().toUpperCase();
  if (PALAVRAS_NAO_CODIGO.has(codUp)) return citaPalavraComoCodigo(textoOriginal, codUp);
  const cod = palavrasDoTexto(String(codigo || '').replace(/^outro:\s*/i, ''));
  if (!cod.length) return false;
  const txt = palavrasDoTexto(textoOriginal);
  for (let i = 0; i + cod.length <= txt.length; i++) {
    let ok = true;
    for (let j = 0; j < cod.length; j++) if (txt[i + j] !== cod[j]) { ok = false; break; }
    if (ok) return true;
  }
  return false;
}

/**
 * Codigos QUE ESTAO NA BASE desta loja e aparecem citados no texto.
 * Diferente de cupomCitadoDesconhecido(), que devolve os que NAO estao.
 */
export function codigosDaBaseCitados(loja, textoOriginal) {
  const lojaKey = normalizarTexto(loja);
  const texto = normalizarTexto(textoOriginal);
  if (!texto) return [];
  const achados = new Set();
  for (const reg of Object.values(E().cupons)) {
    if (!cupomVigente(reg)) continue;
    // Provisorio (so o codigo, sem regra) nao e cupom aplicavel.
    if (reg.provisorio === true) continue;
    if (normalizarTexto(reg.loja) !== lojaKey) continue;
    if (!reg.codigo) continue;
    if (textoCitaCodigo(textoOriginal, reg.codigo)) achados.add(reg.codigo.toUpperCase());
  }
  return [...achados];
}

/**
 * Trecho do post que se refere a UM link especifico.
 *
 * Segmentacao por POSICAO do link, nao por linha em branco: o post de cupom
 * chega do WhatsApp com quebras simples, com quebras duplas ou numa linha unica,
 * dependendo de quem escreveu, e um split por paragrafo devolveria o texto
 * inteiro justamente nos casos em que ele nao serve.
 *
 * O segmento de um link vai do FIM do link anterior ate o fim dele proprio —
 * ou seja, o texto que o antecede e o descreve. E o formato universal desses
 * posts: cabecalho da categoria, cupom, e entao o link.
 *
 * Com um unico link no texto nao ha o que atribuir: o post inteiro fala dele, e
 * a funcao devolve o texto todo (comportamento antigo, de proposito).
 */
export function blocoDoLink(textoOriginal, urlOrigem) {
  const texto = String(textoOriginal || '');
  if (!texto) return null;
  const pos = [];
  for (const m of texto.matchAll(/https?:\/\/\S+/g)) {
    pos.push({ ini: m.index, fim: m.index + m[0].length, url: m[0] });
  }
  if (pos.length <= 1) return texto;
  if (!urlOrigem) return null;
  const alvo = String(urlOrigem).trim().replace(/[)\]}.,;!]+$/, '');
  const k = pos.findIndex(x => x.url.includes(alvo) || alvo.includes(x.url.replace(/[)\]}.,;!]+$/, '')));
  if (k < 0) return null;
  return texto.slice(k === 0 ? 0 : pos[k - 1].fim, pos[k].fim);
}

/**
 * Cupom a aplicar numa oferta capturada de grupo/canal monitorado.
 *
 * Regra unica: o codigo tem de estar ESCRITO no post e cadastrado na base.
 * Post que so fala em "cupom" sem dar codigo sai sem cupom, pelo preco cheio.
 * Ver a nota no fim da funcao.
 */
export function melhorCupom(loja, preco, textoOriginal = '', opcoes = {}) {
  const lojaKey = normalizarTexto(loja);
  const texto = normalizarTexto(textoOriginal);
  if (!texto) return null;
  let melhor = null;

  // ── POST COM VARIOS CUPONS: casamento por BLOCO ──────────────────────────
  // Post de cupom distribui um codigo POR CATEGORIA ("EM MODA E BELEZA: X /
  // EM CELL E TECH: Y"), cada um com sua propria lista. A varredura abaixo le o
  // texto inteiro e escolhe pelo MAIOR desconto, sem olhar a qual link o codigo
  // pertence: em 30/08 isso colou um cupom de moda (10%, teto R$ 25) numa Smart
  // TV, porque o cupom de tech exigia minimo de R$ 1.599 e zerou no calculo.
  //
  // Com UM codigo citado nada muda — e a esmagadora maioria dos posts, e o
  // comportamento antigo segue intacto. Com DOIS OU MAIS, so vale o codigo
  // escrito no mesmo bloco que o link de origem deste produto. Sem bloco
  // identificavel, nenhum codigo passa e a oferta sai sem cupom (ou vai para
  // aprovacao, quem decide isso e o chamador).
  const _citados = codigosDaBaseCitados(loja, textoOriginal);
  let escopo = texto;
  let escopoBruto = textoOriginal;
  if (_citados.length >= 2) {
    const bloco = blocoDoLink(textoOriginal, opcoes.urlOrigem);
    if (!bloco) {
      console.warn('[CUPOM] ' + loja + ': ' + _citados.length + ' cupons citados no post e o link '
        + (opcoes.urlOrigem ? String(opcoes.urlOrigem).slice(0, 60) : '(sem url)')
        + ' nao caiu em nenhum bloco — nenhum cupom aplicado.');
      return null;
    }
    escopo = normalizarTexto(bloco);
    escopoBruto = bloco;
  }

  // Bloco do link deste produto, calculado uma unica vez e so quando um cupom
  // restrito aparece citado. Serve de guarda extra para o restrito: se o post
  // traz varios links e sabemos qual e o nosso, o codigo tem de estar escrito
  // AO LADO dele, nao em outro canto do post.
  let _blocoCache;
  const blocoDesteLink = () => {
    if (_blocoCache === undefined) {
      const b = blocoDoLink(textoOriginal, opcoes.urlOrigem);
      _blocoCache = b || null;
    }
    return _blocoCache;
  };

  for (const reg of Object.values(E().cupons)) {
    if (!cupomVigente(reg)) continue;
    if (normalizarTexto(reg.loja) !== lojaKey) continue;
    if (!reg.codigo) continue;
    if (!textoCitaCodigo(escopoBruto, reg.codigo)) continue;

    // Restrito entra SO por citacao — nunca por escolha do sistema — e, quando
    // conhecemos o link de origem, so se o codigo estiver no bloco dele. Foi a
    // fonte que mandou usar aquele codigo naquele produto; e disso que vem a
    // autorizacao, e ela nao se estende ao post inteiro.
    if (cupomRestrito(reg) && opcoes.urlOrigem) {
      const bloco = blocoDesteLink();
      if (!bloco || !textoCitaCodigo(bloco, reg.codigo)) {
        console.warn('[CUPOM] ' + loja + ': ' + reg.codigo + ' e restrito e nao aparece no bloco '
          + 'deste link — ignorado.');
        continue;
      }
    }

    const desconto = calcularDesconto(reg, preco);
    if (desconto <= 0) continue;

    if (!melhor || desconto > melhor.desconto) melhor = { reg, desconto, citado: true, restrito: cupomRestrito(reg) };
  }
  if (melhor) return melhor;

  // Varios cupons citados e nenhum era do bloco deste link: parar aqui. A etapa
  // generica abaixo escolhe pela base inteira, ignorando o texto — seria a mesma
  // atribuicao as cegas que este bloco existe para impedir, entrando pela porta
  // dos fundos.
  if (_citados.length >= 2) {
    console.warn('[CUPOM] ' + loja + ': nenhum dos ' + _citados.length
      + ' cupons citados se aplica ao bloco deste link — oferta sai sem cupom.');
    return null;
  }

  // ── CUPOM SO POR CITACAO EXPLICITA ──────────────────────────────────────
  // Existia aqui uma etapa 2: se o post falasse "cupom" sem dar codigo, o
  // sistema escolhia sozinho o melhor cupom vigente da loja. A escolha era pelo
  // MAIOR desconto em reais, entao em produto caro sempre ganhava o cupom
  // percentual sem teto — em 03/09 um SHOPEE50AF cadastrado como 50% sem
  // 'limite' entrou num iPhone de R$ 5.561 e anunciou R$ 2.780, metade do
  // preco, com base em um "resgate os cupons na Live" que nao prometia nada
  // daquilo. A inferencia nunca teve como saber se o item era elegivel: quem
  // paga o erro e o membro que chega no checkout com outro valor.
  //
  // A regra passa a ser uma so: cupom entra quando o post escreve o CODIGO e
  // esse codigo esta na base. Nada de deduzir a partir da palavra "cupom".
  //
  // Isto NAO afeta os outros dois caminhos, que continuam valendo:
  //   - cupom VINCULADO ao produto pelo operador (vitrine/painel/bot) — a
  //     escolha automatica da base (melhorCupomAplicavel) foi desligada;
  //   - cupom lido da pagina do anuncio no ML (daPagina) — nao e inferencia,
  //     e o proprio ML declarando o desconto daquele item.
  return null;
}

// Codigos que aparecem depois da palavra "cupom" no texto do grupo-fonte.
// Aceita "cupom XYZ", "cupom: XYZ", "cupom de desconto XYZ".
const REGEX_CODIGO_CITADO = /\bcupo(?:m|ns)\s*(?:de\s+desconto\s*)?:?\s*(?:e|eh|de|do|da)?\s*([A-Z0-9][A-Z0-9._-]{3,29})\b/gi;

// Palavras que seguem "cupom" sem serem codigo. Sem esta lista, texto escrito
// todo em caixa alta geraria aviso a cada mensagem.
const PALAVRAS_NAO_CODIGO = new Set([
  'DESCONTO','DESCONTOS','EXCLUSIVO','EXCLUSIVA','PROMO','PROMOCAO','ANUNCIO',
  'LOJA','LOJAS','LINK','AQUI','ABAIXO','ACIMA','GRATIS','FRETE','APLIQUE',
  'RESGATE','SOMENTE','PRIMEIRA','COMPRA','COMPRAS','APENAS','VALIDO','CLIQUE',
  'NOVOS','USUARIOS','PONTOS','REAIS','MERCADO','LIVRE','SHOPEE','AMAZON',
  'MAGALU','MAGAZINE','LUIZA','PARA','PELO','PELA','COM','SEM','MAIS',
]);

/**
 * Codigos de cupom citados na postagem original que NAO estao na base.
 *
 * Sem o registro nao ha regra (percentual, minimo, teto) para calcular o
 * desconto, entao a oferta sai pelo preco cheio mesmo o post prometendo outro
 * valor. Serve para o operador cadastrar e nao perder as proximas.
 *
 * Conservador de proposito: so aceita token em CAIXA ALTA ou com digito, para
 * nao confundir "cupom do anuncio" com codigo.
 */
export function cupomCitadoDesconhecido(loja, textoOriginal) {
  const texto = String(textoOriginal || '');
  const achados = new Set();
  // Desde 18/11/2026 tambem "codigo: `X`", "cod. X" e codigo entre crases
  // (codigosCitadosNoPost) — antes so "cupom X", e o "Utilize o codigo:
  // `REFORMA50`" da Loucos por Promos passava sem aviso nenhum.
  for (const codigo of codigosCitadosNoPost(texto)) {
    // Ja esta na base. Provisorio (so o codigo, aguardando a regra) segue
    // contando como desconhecido: nao ha regra para calcular o desconto.
    const _reg = cupomPorCodigo(loja, codigo);
    if (_reg && _reg.provisorio !== true) continue;
    achados.add(codigo);
  }
  return [...achados];
}

carregarCuponsBase();

// ── EXTRACAO DE ASIN ──────────────────────────────────────────────────────

const PADROES_ASIN = [
  /\/dp\/(?:product\/)?([A-Z0-9]{10})/i,
  /\/gp\/(?:product|aw\/d|offer-listing)\/([A-Z0-9]{10})/i,
  /\/product\/([A-Z0-9]{10})/i,
  /[?&]asin=([A-Z0-9]{10})/i,
];

// Dois formatos convivem nos grupos-fonte: link direto (amazon.com.br/dp/ASIN)
// e encurtador (amzn.to, a.co, link.amazon). O encurtador NAO carrega o ASIN no
// path — o codigo ali e do shortlink, nao do produto — entao precisa ser
// resolvido por redirect antes de virar consulta na API.
const REGEX_URL_AMAZON = /https?:\/\/(?:[\w-]+\.)*(?:amazon\.com\.br|amzn\.to|amzn\.eu|a\.co|link\.amazon(?:\.com)?)\/\S+/gi;

const UA_NAVEGADOR = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

function asinDeUrl(url) {
  for (const re of PADROES_ASIN) {
    const m = url.match(re);
    if (m) return m[1].toUpperCase();
  }
  return null;
}

// Encurtadores (amzn.to, a.co) nao carregam o ASIN. Segue os redirects
// manualmente. Usa Range para nao baixar a pagina inteira — a Amazon costuma
// ignorar HEAD nesses shortlinks.
async function resolverEncurtador(url, tentativas = 5) {
  let atual = url;
  for (let i = 0; i < tentativas; i++) {
    const res = await fetch(atual, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': UA_NAVEGADOR,
        'Accept-Language': 'pt-BR,pt;q=0.9',
        'Range': 'bytes=0-0',
      },
      signal: AbortSignal.timeout(8000),
    });
    const loc = res.headers.get('location');
    if (!loc) return res.url || atual;
    atual = new URL(loc, atual).href;
    if (asinDeUrl(atual)) return atual;
  }
  return atual;
}

// Nem todo encurtador entrega o destino por header Location: alguns respondem
// 200 com redirect via JS ou meta refresh, e ai a cadeia de redirects termina
// sem ASIN. Neste caso busca a pagina e le o ASIN do canonical.
// So aceita canonical/og:url/campo "asin" — nunca um /dp/ solto no corpo, que
// costuma ser produto recomendado e anunciaria o item errado.
async function asinPorHtml(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA_NAVEGADOR, 'Accept-Language': 'pt-BR,pt;q=0.9' },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 300000);

    const canonical = html.match(/<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i);
    if (canonical) { const a = asinDeUrl(canonical[1]); if (a) return { asin: a, canonical: canonical[1] }; }

    const og = html.match(/<meta[^>]+property=["']og:url["'][^>]*content=["']([^"']+)["']/i);
    if (og) { const a = asinDeUrl(og[1]); if (a) return { asin: a, canonical: og[1] }; }

    const campo = html.match(/["']asin["']\s*:\s*["']([A-Z0-9]{10})["']/i);
    if (campo) return { asin: campo[1].toUpperCase(), canonical: null };

    return null;
  } catch (e) {
    console.warn('[MKT] Falha ao ler HTML de', url, '-', e.message);
    return null;
  }
}

export async function extrairAsins(texto) {
  if (!texto) return [];
  const urls = [...new Set(texto.match(REGEX_URL_AMAZON) || [])]
    .map(u => u.replace(/[)\]}.,;!]+$/, ''));
  const asins = new Set();
  for (const url of urls) {
    let asin = asinDeUrl(url);
    let destino = url;
    if (!asin) {
      try { destino = await resolverEncurtador(url); asin = asinDeUrl(destino); }
      catch (e) { console.warn('[MKT] Falha ao resolver', url, '-', e.message); }
    }
    if (!asin) { const r = await asinPorHtml(destino); asin = r?.asin || null; }
    if (asin) asins.add(asin);
    else console.warn('[MKT] Sem ASIN para', url, '— destino:', destino);
  }
  return [...asins];
}

// ── CREATORS API ──────────────────────────────────────────────────────────

const TOKEN_ENDPOINT = 'https://api.amazon.com/auth/o2/token';  // regiao NA (BR)
const API_BASE       = 'https://creatorsapi.amazon';
const MARKETPLACE    = 'www.amazon.com.br';


// ── CREDENCIAL DE LEITURA x TAG DE DIVULGACAO ────────────────────────────────
// A conta que LE o catalogo e a que RECEBE a comissao passam a ser configuraveis
// em separado. A Creators API exige que o partnerTag enviado no getItems
// pertenca a conta autenticada — por isso a leitura tem tag propria. O link
// publicado nao usa nada disso: e remontado a partir do ASIN e recebe a tag de
// divulgacao no comRastreio.
//
// Sem as variaveis _LEITURA definidas, tudo cai no comportamento antigo (uma
// conta so), entao ligar e desligar e questao de variavel de ambiente.
function credLeitura(nome) {
  return credencialTsp(nome + '_LEITURA') || credencialTsp(nome);
}

// Tag de DIVULGACAO (a que monetiza), nunca a de leitura. Piso de afiliacao de
// todo link Amazon que sai daqui.
export function tagDivulgacaoAmazon() {
  return E().cfg.partnerTag || credencialTsp('AMZ_PARTNER_TAG') || null;
}

export function linkAmazonComTag(asin, tag = null) {
  const base = 'https://www.amazon.com.br/dp/' + asin;
  const t = tag || tagDivulgacaoAmazon();
  if (!t) { console.warn('[MKT] Sem tag de divulgacao: link Amazon sairia sem afiliacao.'); return base; }
  return base + '?tag=' + encodeURIComponent(t);
}

export function contasAmazonSeparadas() {
  return !!(credencialTsp('AMZ_CLIENT_ID_LEITURA') && credencialTsp('AMZ_CLIENT_SECRET_LEITURA'));
}

async function getToken() {
  if (E().token.valor && Date.now() < E().token.expiraEm) return E().token.valor;
  const amzId = credLeitura('AMZ_CLIENT_ID'), amzSecret = credLeitura('AMZ_CLIENT_SECRET');
  if (!amzId || !amzSecret) {
    throw new Error('AMZ_CLIENT_ID / AMZ_CLIENT_SECRET nao configurados.');
  }
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: amzId,
      client_secret: amzSecret,
      scope: 'creatorsapi::default',
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('Token Creators API falhou: ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const data = await res.json();
  E().token = { valor: data.access_token, expiraEm: Date.now() + (data.expires_in - 300) * 1000 };
  return E().token.valor;
}

const RECURSOS = [
  'itemInfo.title',
  'itemInfo.byLineInfo',
  'images.primary.medium',
  'images.primary.large',
  'offersV2.listings.price',
  'offersV2.listings.availability',
  'offersV2.listings.condition',
  'offersV2.listings.dealDetails',
  'offersV2.listings.isBuyBoxWinner',
  'offersV2.listings.merchantInfo',
  'customerReviews.starRating',
  'customerReviews.count',
];

/**
 * Sonda de diagnostico: pede recursos arbitrarios a Creators API e devolve o
 * JSON cru. Serve para descobrir o que a API expoe (ex.: promocao/cupom da
 * pagina) sem arriscar o pipeline com um recurso invalido.
 */
export async function sondarRecursos(asin, recursos) {
  const token = await getToken();
  // Tag da conta AUTENTICADA (leitura). Nao e a tag que vai no link publicado.
  const partnerTag = credencialTsp('AMZ_PARTNER_TAG_LEITURA')
                  || E().cfg.partnerTag || credencialTsp('AMZ_PARTNER_TAG');
  const res = await fetch(API_BASE + '/catalog/v1/getItems', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'x-marketplace': MARKETPLACE },
    body: JSON.stringify({
      itemIds: [asin], itemIdType: 'ASIN', marketplace: MARKETPLACE,
      partnerTag, partnerType: 'Associates', resources: recursos,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const texto = await res.text();
  try { return { status: res.status, corpo: JSON.parse(texto) }; }
  catch (e) { return { status: res.status, corpo: texto.slice(0, 600) }; }
}

// GetItems aceita ate 10 ASINs por chamada.
export async function buscarProdutos(asins) {
  if (!asins.length) return [];
  const token = await getToken();
  // Tag da conta AUTENTICADA (leitura). Nao e a tag que vai no link publicado.
  const partnerTag = credencialTsp('AMZ_PARTNER_TAG_LEITURA')
                  || E().cfg.partnerTag || credencialTsp('AMZ_PARTNER_TAG');
  if (!partnerTag) throw new Error('partnerTag nao configurado.');

  const lotes = [];
  for (let i = 0; i < asins.length; i += 10) lotes.push(asins.slice(i, i + 10));

  const itens = [];
  for (const lote of lotes) {
    const res = await fetch(API_BASE + '/catalog/v1/getItems', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
        'x-marketplace': MARKETPLACE,
      },
      body: JSON.stringify({
        itemIds: lote,
        itemIdType: 'ASIN',
        marketplace: MARKETPLACE,
        partnerTag,
        partnerType: 'Associates',
        resources: RECURSOS,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const corpo = (await res.text()).slice(0, 300);
      console.error('[MKT] getItems', res.status, corpo);
      // 401/403 nao e falha de rede: a conta de Associados perdeu elegibilidade
      // (AssociateNotEligible) ou a credencial caiu. Marca a API como fora do ar
      // por um tempo para o pipeline usar o modo sem API sem gastar uma chamada
      // condenada por mensagem. Quando a conta voltar, o TTL expira e o caminho
      // normal e retomado sozinho — sem deploy.
      if (res.status === 401 || res.status === 403) marcarApiIndisponivel(res.status, corpo);
      continue;
    }
    const data = await res.json();
    itens.push(...(data?.itemsResult?.items || []));
    if (lotes.length > 1) await new Promise(r => setTimeout(r, 1100));
  }
  return itens;
}

// ── BUSCA POR TERMO (05/11/2026) ─────────────────────────────────────────
// Usada pelos avisos de preco para achar o mesmo produto na Amazon quando o
// cliente pediu o alerta de outra loja. Devolve itens crus da Creators API
// (mesmo formato do getItems, para passar pelo normalizar). Erro vira exception
// com o status, para o painel mostrar o motivo.
export async function buscarAmazonPorTermo(termo, n = 10) {
  const q = String(termo || '').trim().slice(0, 200);
  if (!q) return [];
  const token = await getToken();
  const partnerTag = credencialTsp('AMZ_PARTNER_TAG_LEITURA')
                  || E().cfg.partnerTag || credencialTsp('AMZ_PARTNER_TAG');
  if (!partnerTag) throw new Error('partnerTag nao configurado.');
  const res = await fetch(API_BASE + '/catalog/v1/searchItems', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'x-marketplace': MARKETPLACE },
    body: JSON.stringify({
      keywords: q, searchIndex: 'All', itemCount: Math.min(10, Math.max(1, n)),
      marketplace: MARKETPLACE, partnerTag, partnerType: 'Associates', resources: RECURSOS,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const texto = await res.text();
  if (!res.ok) throw new Error('searchItems ' + res.status + ': ' + texto.slice(0, 160));
  let data = null;
  try { data = JSON.parse(texto); } catch (e) { throw new Error('searchItems resposta nao-JSON'); }
  return data?.searchResult?.items || data?.itemsResult?.items || data?.items || [];
}

// ── NORMALIZACAO ──────────────────────────────────────────────────────────

// A Amazon pode devolver mais de um listing para o mesmo ASIN (ex.: um Prime
// Exclusive e um aberto) e a ordem NAO e garantida. Anunciar o preco Prime como
// se fosse geral gera reclamacao no grupo, entao prioriza o buy box.
function escolherListing(item) {
  const listings = item?.offersV2?.listings || [];
  if (!listings.length) return null;
  return listings.find(l => l.isBuyBoxWinner) || listings[0];
}

export function normalizar(item) {
  const l = escolherListing(item);
  const preco = l?.price?.money;
  const de    = l?.price?.savingBasis?.money;
  const desconto = (de?.amount && preco?.amount)
    ? Math.round((1 - preco.amount / de.amount) * 100)
    : 0;

  return {
    asin: item.asin,
    titulo: item?.itemInfo?.title?.displayValue || '',
    marca: item?.itemInfo?.byLineInfo?.brand?.displayValue || '',
    imagemUrl: item?.images?.primary?.medium?.url || item?.images?.primary?.large?.url || null,
    // O detailPageURL volta da API ja colado na tag da conta autenticada e com
    // linkCode=ogi. Como quem monetiza e outra conta, o link e remontado do
    // zero a partir do ASIN — ja COM a tag de divulgacao.
    //
    // A tag entra aqui, e nao so no comRastreio, porque nem todo caminho passa
    // por ele: /mkt/montar (aba Criar Oferta), a base de produtos e a vitrine
    // usam produto.link direto. Antes isso funcionava porque o link vinha da
    // API com tag embutida; ao remontar do ASIN essa garantia se perdeu e a
    // oferta saia sem afiliacao. O comRastreio continua sobrescrevendo com a
    // tag do pool quando houver, e comTagDoGrupo com a tag do grupo.
    link: linkAmazonComTag(item.asin),
    preco: preco?.amount ?? null,
    precoTexto: preco?.displayAmount || null,
    precoDe: de?.amount ?? null,
    precoDeTexto: de?.displayAmount || null,
    desconto,
    // A OffersV2 usa varios tipos para produto compravel (IN_STOCK_SCARCE,
    // LEADTIME, AVAILABLE_DATE, PREORDER...). Exigir so IN_STOCK marcava como
    // esgotado item com preco e buy box. Indisponivel = sem preco ou tipo
    // explicitamente fora de estoque.
    disponivel: !!preco?.amount
      && !/^(OUT_OF_STOCK|UNAVAILABLE)$/i.test(String(l?.availability?.type || '')),
    vendedor: l?.merchantInfo?.name || null,
    ehDeal: Boolean(l?.dealDetails),
    dealTermina: l?.dealDetails?.endTime || null,
    nota: item?.customerReviews?.starRating?.value ?? null,
    avaliacoes: item?.customerReviews?.count ?? null,
    loja: 'Amazon',
  };
}

// ── PRECO A VISTA (Pix/NuPay) ─────────────────────────────────────────────
// A Creators API devolve SO o preco a prazo. No ASIN B07G7VTQ29 ela diz
// R$ 100,04 enquanto a pagina mostra R$ 72,02 em destaque, com "a vista no Pix
// ou NuPay (28% off)" logo abaixo e "ou em ate 4x de R$ 25,01 (total parcelado
// R$ 100,04)". Nao e cupom nem promocao de vendedor: e desconto de meio de
// pagamento, e o enum de recursos aceitos pela API (validado em 09/09 pedindo
// um recurso invalido de proposito) nao tem NENHUM campo para ele. Publicar o
// numero da API era anunciar 28% acima do que o membro ve ao abrir o link —
// pior do que errar para cima: perde a oferta para quem anuncia o certo.
//
// Unica fonte e a propria PDP. Tres marcadores estaveis:
//   items[0.base][customerVisiblePrice][amount]  valor exato do buy box
//   oneTimePaymentPrice_feature_div              "a vista no X (N% off)"
//   promotionMessageInsideBuyBox_feature_div     "Ou em ate 4x de R$ ..."
//
// Detalhe que faz toda a diferenca: a PRIMEIRA requisicao de um IP sem cookie
// volta com a pagina inteira (1,2 MB, sem CAPTCHA) porem com o bloco de preco
// VAZIO. Com o cookie de sessao da resposta anterior ela vem completa. Sem o
// jar e a segunda tentativa o scraping parece funcionar e nao extrai nada.
const AVISTA_TTL_MS       = 30 * 60 * 1000;   // achou: preco muda, mas nao a cada minuto
const AVISTA_TTL_VAZIO_MS = 6 * 3600e3;       // nao tem a vista: raramente passa a ter
// Os tres marcadores vivem nos primeiros ~400 KB; ler 1,5 MB por produto so
// para descartar 1,1 MB multiplicaria a banda de um disparo de lista por dez.
const AVISTA_CORTE_BYTES  = 700 * 1024;

const _avistaCache = new Map();
let _avistaCookies = '';

// A Amazon nao devolve 403 nem CAPTCHA quando barra: manda 200 com uma pagina
// de ~4 KB em ingles. Confirmado em producao — a leitura funcionou algumas
// vezes e depois passou a voltar 3.900 bytes com lang="en-us". Sem reconhecer
// isso o pipeline gravaria "produto sem a vista" por 6h a cada bloqueio, que e
// exatamente o erro que esta feature existe para corrigir.
const AVISTA_MIN_BYTES  = 200 * 1024;   // PDP real passa de 1 MB; bloqueio nao chega a 5 KB
const AVISTA_FALHAS_MAX = 3;
const AVISTA_PAUSA_MS   = 30 * 60 * 1000;
let _avistaFalhas = 0;
let _avistaPausaAte = 0;

/** Estado da leitura de PDP, para o painel e para o diagnostico. */
export function estadoAVista() {
  return {
    pausadoAte: _avistaPausaAte ? new Date(_avistaPausaAte).toISOString() : null,
    pausado: Date.now() < _avistaPausaAte,
    falhasSeguidas: _avistaFalhas,
    emCache: _avistaCache.size,
    comAVista: [..._avistaCache.values()].filter(v => v.dados).length,
  };
}

const RE_AVISTA_VALOR   = /customerVisiblePrice\]\[amount\]"\s+value="([\d.]+)"/;
const RE_AVISTA_MSG     = /[\u00e0a]\s*vista\s+no\s+([^<(]{1,60}?)\s*\((\d{1,2})%\s*off\)/i;
const RE_AVISTA_PARCELA = /em at[\u00e9e]\s*(\d{1,2})x\s*de\s*R\$\s*[\d.]*\d,\d{2}/i;

function guardarCookiesAmazon(res) {
  const brutos = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  if (!brutos.length) return;
  const jar = new Map();
  for (const par of String(_avistaCookies).split('; ').filter(Boolean)) {
    const i = par.indexOf('=');
    if (i > 0) jar.set(par.slice(0, i), par.slice(i + 1));
  }
  for (const c of brutos) {
    const par = String(c).split(';')[0];
    const i = par.indexOf('=');
    if (i > 0) jar.set(par.slice(0, i).trim(), par.slice(i + 1).trim());
  }
  _avistaCookies = [...jar].map(([k, v]) => k + '=' + v).join('; ');
}

/** Le a PDP ate os marcadores aparecerem ou ate o corte, e aborta o resto. */
async function baixarPaginaProduto(asin) {
  const res = await fetch('https://www.amazon.com.br/dp/' + asin, {
    redirect: 'follow',
    headers: {
      'User-Agent': UA_NAVEGADOR,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none', 'Upgrade-Insecure-Requests': '1',
      ...(_avistaCookies ? { 'Cookie': _avistaCookies } : {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  guardarCookiesAmazon(res);
  if (!res.ok || !res.body) return '';

  const leitor = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let html = '', bytes = 0;
  try {
    while (true) {
      const { done, value } = await leitor.read();
      if (done) break;
      bytes += value.length;
      html += dec.decode(value, { stream: true });
      if (bytes >= AVISTA_CORTE_BYTES) break;
      // Desde 18/11/2026 a mesma leitura serve aos cupons do anuncio: o bloco
      // promoPriceBlockMessage fica DEPOIS do preco (~430-490 KB). Para so
      // quando os marcadores do a vista apareceram E o bloco de cupons ja
      // passou; sem bloco de cupons, segue ate o corte (700 KB).
      if (RE_AVISTA_VALOR.test(html) && RE_AVISTA_MSG.test(html) && blocoCuponsAmazonLido(html)) break;
    }
  } finally {
    try { await leitor.cancel(); } catch (_) {}
  }

  // Pagina barrada: curta demais para ser uma PDP. Devolve vazio para o
  // chamador tratar como falha de rede, nao como "produto sem a vista".
  if (html.length < AVISTA_MIN_BYTES && !RE_AVISTA_VALOR.test(html)) return '';
  _pdpRecente.set(asin, { em: Date.now(), html });
  if (_pdpRecente.size > 30) _pdpRecente.delete(_pdpRecente.keys().next().value);
  return html;
}

/**
 * Extrai o preco a vista do HTML. Devolve null quando nao ha desconto de meio
 * de pagamento — que e o caso da maioria dos produtos.
 *
 * Guarda de sanidade contra o pior erro possivel aqui: anunciar um numero menor
 * que o real. Sem os dois marcadores, ou com valor >= preco da API, ou abaixo
 * da metade dele (sinal de que a regex pegou preco de outro item da pagina),
 * devolve null e a mensagem sai com o preco da API, como sempre saiu.
 */
// Preco que o cliente ve no buy box. A pagina inteira (Railway) traz o campo
// customerVisiblePrice; os trechos que a extensao devolve (20/11/2026) trazem o
// bloco corePrice, com o "priceAmount" do JSON ou o a-offscreen do priceToPay.
function precoVisivelDaPagina(html) {
  const s = String(html || '');
  const mV = RE_AVISTA_VALOR.exec(s);
  if (mV) return Number(mV[1]);
  const mP = /"priceAmount"\s*:\s*([\d.]+)/.exec(s);
  if (mP) return Number(mP[1]);
  const i = s.search(/priceToPay|apex-pricetopay/);
  if (i >= 0) {
    const mO = /a-offscreen">(?:\s|&nbsp;)*R\$(?:\s|&nbsp;)*([\d.]+,\d{2})/.exec(s.slice(i, i + 3000));
    if (mO) return Number(mO[1].replace(/\./g, '').replace(',', '.'));
  }
  return null;
}

function extrairAVista(html, precoApi) {
  const mMsg   = RE_AVISTA_MSG.exec(html);
  const visivel = precoVisivelDaPagina(html);
  if (!(visivel > 0)) return null;

  const preco = visivel;
  const api   = Number(precoApi);
  if (!Number.isFinite(preco) || !Number.isFinite(api)) return null;
  if (preco >= api || preco < api * 0.5) return null;

  // Buy box sem a frase "a vista no X (N% off)" (11/11/2026, #44507: API
  // R$ 55,43, pagina R$ 47,12, frase ausente em todas as 126 leituras do cache).
  // O customerVisiblePrice e o numero que o cliente ve ao abrir o link: vale
  // como preco da loja. Sem a frase nao se sabe a condicao, entao nao se
  // anuncia Pix nem parcelamento (semCondicao) — so o preco.
  if (!mMsg) {
    const pctCalc = Math.round((1 - preco / api) * 100);
    if (!(pctCalc > 0)) return null;
    return { preco, percentual: pctCalc, meios: null, parcelas: null, semCondicao: true };
  }

  const pct = Number(mMsg[2]);
  if (!pct) return null;
  const mPar = RE_AVISTA_PARCELA.exec(html);
  return {
    preco,
    percentual: pct,
    meios: mMsg[1].replace(/\s+/g, ' ').trim(),
    parcelas: mPar ? Number(mPar[1]) : null,
  };
}

/**
 * Preco que a mensagem vai anunciar: o a vista quando existir, senao o a prazo.
 * Mesma conta do varsDoProduto — existe separada porque o gate de divergencia
 * de preco (server.js) precisa do numero publicado sem renderizar o template.
 */
export function precoAnunciadoDe(p, cupom) {
  const prazo = cupom ? Math.max(0, p.preco - cupom.desconto) : p.preco;
  if (!p.precoAVista || !p.avistaPct) return prazo;
  return cupom ? Math.floor(prazo * (1 - p.avistaPct / 100) * 100) / 100 : p.precoAVista;
}

// ── A VISTA DEDUZIDO DO POST ──────────────────────────────────────────────
// Quando a Amazon barra a leitura da PDP sobra uma fonte: o proprio post. O
// grupo copia o numero que a pagina mostra em destaque — que hoje e o a vista.
// Nao vale para qualquer diferenca: exige que o texto CITE a condicao (pix,
// nupay, a vista) e que a queda caiba na faixa de desconto de meio de pagamento
// que a Amazon pratica. Fora disso a diferenca tem outra causa (cupom, oferta
// que morreu, produto errado) e deduzir seria inventar.
//
// Diferenca de confianca em relacao a PDP: aqui a fonte e um terceiro. Fica
// registrado em avistaOrigem para o card da fila mostrar de onde veio o numero.
const AVISTA_POST_MIN = 0.05;
const AVISTA_POST_MAX = 0.35;
const RE_AVISTA_TEXTO = /\bpix\b|\bnupay\b|[\u00e0a]\s*vista|\bavista\b/i;

// Condicao de outra natureza citada no texto: o preco baixo tem explicacao que
// nao e desconto a vista, entao nao ha o que deduzir.
export const RE_PRECO_EXPLICADO = /programe e poupe|recorr[\u00eae]ncia|assinatur|assine|primeira compra|1[\u00aaa]\s*compra|cashback|clube/i;

export function precosDeclaradosNoTexto(texto) {
  // Parcela nunca e preco do produto: '12x de R$ 99' viraria divergencia de 90%.
  const limpo = String(texto || '').replace(/\d+\s*x\s*(?:de\s*)?R\$\s*[\d.]+,?\d*/gi, ' ');
  return [...limpo.matchAll(/R\$\s*([\d.]{1,12},\d{2}|\d{2,7})(?![\d,])/gi)]
    .map(m => Number(m[1].replace(/\./g, '').replace(',', '.')))
    .filter(v => Number.isFinite(v) && v > 0);
}

// ── PRECO 'POR' DECLARADO NO POST ─────────────────────────────────────────
// Regra da operacao (10/09): oferta capturada de grupo/canal monitorado sai com
// o preco que o POST anuncia, nao com o da API. API do ML, Amazon e Shopee
// devolve preco de balcao: nao enxerga Pix, Programe e Poupe, campanha do
// anuncio nem o preco que o vendedor mostrou para quem clicou. O post escreve o
// que o comprador paga. A oferta cai no bot e o operador julga.
//
// Diferente de precosDeclaradosNoTexto (que pega o MENOR valor para o gate de
// divergencia), aqui o numero vai AO AR — entao a leitura e por contexto:
// descarta 'de'/riscado, parcela, frete/minimo/cashback/OFF e preco por
// unidade; prefere o valor rotulado ('por', 'valor', 'a vista', 'com cupom').
// Ambiguo (dois 'por', tres valores soltos) devolve null e nada muda.
const RE_REAIS_POST = /(~?)[ \t]*R\$[ \t]*([\d.]{1,12},\d{1,2}|\d{1,3}(?:\.\d{3})+|\d{1,7})(?![\d,])([ \t]*~)?/gi;
const RE_RUIDO_ANTES = /(?:acima de|a partir de|m[ií]nim[oa](?: de)?|compras? (?:de|acima)|frete|cashback|economi[sz]e|economia de|ganhe|desconto de|limite de|at[eé]|vale|cupom de|off de)\s*:?$/;
// Preco por unidade ('R$ 0,62 a tira', 'R$ 1,99 cada', 'R$ 3,50/lata') e
// conta de quem posta, nao o preco do produto: em 03/11 o post 'R$ 44 em 2x
// (R$ 0,62 a tira)' leu 0,62 e a oferta de fralda ficou retida por divergencia.
const UNIDADE_POST = '(?:unidade|unid|und|un|tira|fralda|lata|latinha|garrafa|rolo|c[a\u00e1]psula|sach[e\u00ea]|dose|lavagem|folha|pe[c\u00e7]a|barra|comprimido|refil|quilo|kg|litro|ml|l|metro|m)(?![a-z\u00e0-\u00fa0-9])';
const RE_RUIDO_DEPOIS = new RegExp('^\\s*(?:off\\b|de desconto|em desconto|de cashback|em cashback|de volta|de economia|em compras|na primeira|a menos|(?:de\\s+)?frete'
  + '|cada(?![a-z\u00e0-\u00fa])|(?:a|o|cada|por|p\\/)\\s+' + UNIDADE_POST + '|\\/\\s*' + UNIDADE_POST + ')');
const RE_DE_ANTES  = /(?:^|\s)(?:de|era|antes)\s*:?$/;
const RE_POR_ANTES = /(?:^|\s)(?:por|apenas|so|só|valor|pre[cç]o|sai|saindo)\s*:?$/;
const RE_POR_DEPOIS = /^\s*(?:[àa]\s*vista|avista|no\s+pix|pix|com\s+(?:o\s+)?cupom|usando)/;

const normCtx = s => String(s || '').toLowerCase()
  .replace(/[^\p{L}\p{N}:$\/,.\s]/gu, ' ').replace(/[ \t]+/g, ' ').trim();

/** Preco POR anunciado no post, ou null quando nao da para afirmar. */
export function precoPorDoPost(texto) {
  const t = String(texto || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\d+\s*x\s*(?:de\s*)?R\$\s*[\d.]+(?:,\d{1,2})?/gi, ' ')
    .replace(/(?:em\s+at[eé]\s+)?\d+\s*x\s+sem\s+juros/gi, ' ');
  const por = [], neutros = [];
  for (const m of t.matchAll(RE_REAIS_POST)) {
    const valor = Number(m[2].replace(/\./g, '').replace(',', '.'));
    if (!Number.isFinite(valor) || valor <= 0) continue;
    const iniLinha = t.lastIndexOf('\n', m.index) + 1;
    const fimM = m.index + m[0].length;
    const fimLinha = t.indexOf('\n', fimM) < 0 ? t.length : t.indexOf('\n', fimM);
    let antes = normCtx(t.slice(Math.max(iniLinha, m.index - 40), m.index));
    const depois = normCtx(t.slice(fimM, Math.min(fimLinha, fimM + 30)));
    if (RE_RUIDO_ANTES.test(antes) || RE_RUIDO_DEPOIS.test(depois)) continue;
    // Rotulo na linha de cima ("*VALOR*" + linha em branco + "R$ 49"): so vale
    // quando a propria linha nao tem texto antes do valor e a de cima e curta.
    if (!antes) {
      const anterior = t.slice(0, iniLinha).split('\n').map(normCtx).filter(Boolean).pop() || '';
      if (anterior.length <= 20) antes = anterior;
    }
    const riscado = !!m[1] && !!m[3];
    if (riscado || RE_DE_ANTES.test(antes)) continue;
    const item = { valor, semCentavos: !m[2].includes(',') };
    if (RE_POR_ANTES.test(antes) || RE_POR_DEPOIS.test(depois)) por.push(item);
    else neutros.push(item);
  }
  const unicos = a => [...new Map(a.map(x => [x.valor, x])).values()];
  const p = unicos(por), n = unicos(neutros);
  if (p.length === 1) return { preco: p[0].valor, semCentavos: p[0].semCentavos, rotulado: true };
  if (p.length > 1)   return null;
  if (n.length === 1) return { preco: n[0].valor, semCentavos: n[0].semCentavos, rotulado: false };
  // Dois valores soltos numa oferta de um produto so: o maior e o 'de' sem rotulo.
  // Menor abaixo de 10% do maior nao e 'de/por' (desconto de 90%+): e outro
  // numero (unidade sem rotulo, brinde). Ambiguo — nada muda.
  if (n.length === 2) {
    const x = n[0].valor < n[1].valor ? n[0] : n[1], y = x === n[0] ? n[1] : n[0];
    if (x.valor < y.valor * 0.10) return null;
    return { preco: x.valor, semCentavos: x.semCentavos, rotulado: false };
  }
  return null;
}

/** Preco a vista deduzido do texto do post, ou null. */
export function avistaDoTexto(texto, precoApi) {
  const t = String(texto || '');
  if (!precoApi || !RE_AVISTA_TEXTO.test(t) || RE_PRECO_EXPLICADO.test(t)) return null;
  const declarados = precosDeclaradosNoTexto(t);
  if (!declarados.length) return null;
  const declarado = Math.min(...declarados);
  const queda = 1 - declarado / precoApi;
  if (queda < AVISTA_POST_MIN || queda > AVISTA_POST_MAX) return null;
  return {
    preco: declarado,
    percentual: Math.round(queda * 100),
    meios: 'Pix',
    parcelas: null,
    origem: 'post',
  };
}

/** Preco a vista do ASIN, com cache. null quando o produto nao tem. */
// ── PARCELAMENTO DA PDP (06/11/2026) ─────────────────────────────────────
// A API não traz parcelas; a página traz a tabela "Prazo | Total (R$)" do
// cartão (InstallmentCalculatorTableCredit). Usado pelo Tico quando o cliente
// quer o alerta pelo valor parcelado: o código converte o parcelado desejado
// no preço à vista equivalente. Cache de 2 h por ASIN; falha devolve null.
const _parcelasCache = new Map();
const RE_PARC_LINHA = /Em\s*(\d{1,2})x\s*de\s*R\$(?:&nbsp;|\s)*([\d.]+,\d{2})\s*<br>\s*<span[^>]*>\s*(sem|com)\s+juros\s*<\/span>\s*<\/td>\s*<td[^>]*>\s*R\$(?:&nbsp;|\s)*([\d.]+,\d{2})/gi;
const numBr = s => Number(String(s).replace(/\./g, '').replace(',', '.'));
export async function lerParcelamentoAmazon(asin) {
  if (!/^[A-Z0-9]{10}$/i.test(String(asin || ''))) return null;
  const c = _parcelasCache.get(asin);
  if (c && Date.now() - c.em < 2 * 3600000) return c.r;
  let html = '';
  try {
    const res = await fetch('https://www.amazon.com.br/dp/' + asin, {
      redirect: 'follow',
      headers: {
        'User-Agent': UA_NAVEGADOR,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none', 'Upgrade-Insecure-Requests': '1',
        ...(_avistaCookies ? { 'Cookie': _avistaCookies } : {}),
      },
      signal: AbortSignal.timeout(20000),
    });
    guardarCookiesAmazon(res);
    if (!res.ok || !res.body) return null;
    const leitor = res.body.getReader();
    const dec = new TextDecoder('utf-8');
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await leitor.read();
        if (done) break;
        bytes += value.length;
        html += dec.decode(value, { stream: true });
        if (bytes >= 1800 * 1024) break;
        const i = html.indexOf('InstallmentCalculatorTableCredit');
        if (i >= 0 && html.indexOf('</table>', i) > 0) break;
      }
    } finally { try { await leitor.cancel(); } catch (_) {} }
  } catch (e) { return null; }
  const i = html.indexOf('InstallmentCalculatorTableCredit');
  if (i < 0) { _parcelasCache.set(asin, { em: Date.now(), r: null }); return null; }
  const tabela = html.slice(i, html.indexOf('</table>', i) + 8);
  const opcoes = new Map();
  let m; RE_PARC_LINHA.lastIndex = 0;
  while ((m = RE_PARC_LINHA.exec(tabela))) {
    const n = Number(m[1]);
    if (!opcoes.has(n)) opcoes.set(n, { n, parcela: numBr(m[2]), total: numBr(m[4]), juros: m[3].toLowerCase() === 'com' });
  }
  const mV = RE_AVISTA_VALOR.exec(html);
  const mP = /"priceAmount"\s*:\s*([\d.]+)/.exec(html);
  const precoPagina = mV ? Number(mV[1]) : mP ? Number(mP[1]) : null;
  const r = opcoes.size ? { precoPagina: precoPagina > 0 ? precoPagina : null, opcoes: [...opcoes.values()].sort((a, b) => a.n - b.n), em: new Date().toISOString() } : null;
  _parcelasCache.set(asin, { em: Date.now(), r });
  return r;
}

export async function lerPrecoAVista(asin, precoApi, opcoes = {}) {
  if (!asin || !precoApi) return null;
  const visto = _avistaCache.get(asin);
  if (!opcoes.forcar && visto && Date.now() - visto.em < (visto.dados ? AVISTA_TTL_MS : AVISTA_TTL_VAZIO_MS)) {
    return visto.dados;
  }

  // Railway barrado (pausa) ou sem a pagina: o preco visivel vem da extensao
  // Captura Tica (20/11/2026, #49526: API R$ 88,98, pagina R$ 79,99 — o
  // menor dos dois e o que vale). A pagina fica guardada para a leitura de
  // cupons logo em seguida nao pedir de novo.
  const pelaExtensao = async () => {
    try {
      const pg = await pedirPaginaAmazon('https://www.amazon.com.br/dp/' + asin, { motivo: 'preco' });
      if (!pg || pg.semProduto || !pg.html) return null;
      _pdpRecente.set(asin, { em: Date.now(), html: pg.html });
      if (_pdpRecente.size > 30) _pdpRecente.delete(_pdpRecente.keys().next().value);
      const d = extrairAVista(pg.html, precoApi);
      _avistaCache.set(asin, { em: Date.now(), dados: d });
      if (d) console.log('[AVISTA] ' + asin + ' R$ ' + d.preco + ' (' + d.percentual + '% abaixo da API, pagina via extensao)');
      return d;
    } catch (e) { return null; }
  };

  // Bloqueado ha pouco: nao insiste. Cada tentativa durante a pausa so renova
  // o motivo do bloqueio, e a oferta sai com o preco a prazo de qualquer jeito.
  if (!opcoes.forcar && Date.now() < _avistaPausaAte) return pelaExtensao();

  let dados = null, html = '';
  try {
    html = await baixarPaginaProduto(asin);
    // Primeira leitura sem cookie volta sem o bloco de preco: repete uma vez,
    // agora com a sessao que a propria resposta acabou de entregar.
    if (html && !RE_AVISTA_VALOR.test(html) && _avistaCookies) {
      html = await baixarPaginaProduto(asin);
    }
    dados = html ? extrairAVista(html, precoApi) : null;
  } catch (e) {
    // Falha de rede NAO vira cache negativo: seria silenciar o a vista por 6h
    // por causa de um timeout.
    console.warn('[AVISTA] ' + asin + ' — ' + e.message);
    return pelaExtensao();
  }

  if (!html) {
    // Sem pagina nao ha o que concluir sobre o produto: nada de cache negativo.
    if (++_avistaFalhas >= AVISTA_FALHAS_MAX) {
      _avistaPausaAte = Date.now() + AVISTA_PAUSA_MS;
      _avistaFalhas = 0;
      console.warn('[AVISTA] Amazon barrando a leitura de PDP — pausado por 30 min. '
        + 'As ofertas seguem saindo com o preco a prazo da API.');
    }
    return pelaExtensao();
  }
  // Pagina sem o preco visivel (intermediaria de robo, HTML cortado): o
  // Railway nao viu o produto, entao a extensao tenta.
  if (!dados && !(precoVisivelDaPagina(html) > 0)) return pelaExtensao();
  _avistaFalhas = 0;

  _avistaCache.set(asin, { em: Date.now(), dados });
  if (dados) console.log('[AVISTA] ' + asin + ' R$ ' + dados.preco + ' (' + dados.percentual + '% ' + (dados.semCondicao ? 'no buy box, sem frase de condicao' : 'no ' + dados.meios) + ')');
  return dados;
}

/**
 * Diagnostico do parse: baixa a PDP e conta o que cada marcador encontrou, sem
 * cache. Existe porque "avista: null" tem cinco causas possiveis (pagina sem
 * preco, sem sessao, HTML novo, corte curto, produto sem a vista) e nenhuma
 * delas aparece no resultado normal.
 */
export async function diagnosticarAVista(asin, precoApi) {
  const passos = [];
  for (let i = 1; i <= 2; i++) {
    const html = await baixarPaginaProduto(asin);
    const mV = RE_AVISTA_VALOR.exec(html);
    const mM = RE_AVISTA_MSG.exec(html);
    const mP = RE_AVISTA_PARCELA.exec(html);
    passos.push({
      tentativa: i,
      tamanho: html.length,
      temCookies: !!_avistaCookies,
      valor: mV ? mV[1] : null,
      msg: mM ? (mM[1].replace(/\s+/g, ' ').trim() + ' | ' + mM[2] + '%') : null,
      parcelas: mP ? mP[1] : null,
      temBuyBox: html.includes('qualifiedBuybox'),
      temCorePrice: html.includes('apex-pricetopay-value'),
      extraido: extrairAVista(html, precoApi),
      amostraPreco: html.slice(Math.max(0, html.indexOf('corePrice_feature_div')), html.indexOf('corePrice_feature_div') + 400),
    });
    if (mV && mM) break;
  }
  return passos;
}

/**
 * Anexa o preco a vista ao produto normalizado. Muta e devolve o mesmo objeto
 * para os chamadores continuarem lineares. Desligavel por config
 * (cfg.lerAVistaAmazon = false) se a Amazon mudar o HTML e o parse comecar a
 * errar — sem deploy.
 */
export async function comPrecoAVista(p, texto = '') {
  if (!p || p.loja !== 'Amazon' || !p.asin || !p.preco) return p;
  if (E().cfg.lerAVistaAmazon === false) return p;
  // A PDP vence sempre que responde: e a pagina que o membro vai abrir. O post
  // so entra quando ela nao veio — bloqueio, timeout ou HTML novo.
  const a = await lerPrecoAVista(p.asin, p.preco)
         || (E().cfg.avistaDoPost === false ? null : avistaDoTexto(texto, p.preco));
  if (!a) return p;
  // Buy box mais barato que a API, sem condicao de pagamento: e o preco da
  // loja (regra do Davi, 20/11/2026: vale o menor entre API e pagina). Vira o
  // proprio preco, e o cupom passa a ser calculado sobre ele. precoApi fica
  // para o frescor comparar a releitura da API com o numero da API.
  if (a.semCondicao && a.origem !== 'post' && a.preco > 0 && a.preco < p.preco) {
    p.precoApi = p.preco;
    p.preco = a.preco;
    p.precoOrigem = 'pagina';
    if (p.precoDe > p.preco) p.desconto = Math.round((1 - p.preco / p.precoDe) * 100);
    console.log('[PRECO-AMZ] ' + p.asin + ' pagina R$ ' + a.preco + ' < API R$ ' + p.precoApi + ' — vale o da pagina');
    return p;
  }
  p.precoAVista = a.preco;
  p.avistaPct   = a.percentual;
  p.avistaMeios = a.meios;
  p.avistaParcelas = a.parcelas;
  p.avistaSemCondicao = !!a.semCondicao;
  p.avistaOrigem = a.origem || 'pdp';
  if (a.origem === 'post') {
    console.log('[AVISTA] ' + p.asin + ' R$ ' + a.preco + ' (' + a.percentual + '%) deduzido do post');
  }
  return p;
}

// ── CUPONS DO ANUNCIO DA AMAZON (18/11/2026) ─────────────────────────────
// A pagina do produto traz os cupons vigentes no bloco promoPriceBlockMessage
// — um item por cupom, cada um com um selo (label id="greenBadge<k>", ex.:
// "Só no app: 50%", "Salve o cupom R$20", "Promoção") e uma mensagem
// (span id="promoMessageCXCW<k>" ou "promoMessage<k>", ex.: "off em
// Construção. Insira o código REFORMA50 na finalização da compra", ": BF40").
// Serve para tres coisas na captura dos grupos-fonte:
//   1. o post cita o codigo e a pagina tambem: o cupom vale, a oferta sai com
//      o preco com cupom e a mensagem leva o codigo;
//   2. o post cita um codigo que NAO esta mais na pagina: cupom acabou, a
//      oferta vai para revisao (cupomPaginaAusente);
//   3. o post fala em cupom/desconto no carrinho sem dar o codigo, ou nem fala:
//      o codigo da pagina entra (e a loja declarando, nao inferencia — mesmo
//      criterio do cupom da pagina do ML).
// Ficam de fora cupom de primeira compra, exclusivo Prime (salvo quando o
// proprio post cita o codigo: ai entra com a linha IMPORTANTE) e promocao sem
// codigo nem valor ("Compre agora e economize mais 15%"). "Só no app" vira a
// linha IMPORTANTE. A pagina lida e a de /dp/ASIN sem vendedor fixo — a mesma
// que o nosso link abre: se o buy box for outro vendedor sem o cupom, o cupom
// nao aparece e a oferta nao sai com ele.
// Leitura: pela mesma visita a pagina do preco a vista (cache de 2 min) ou,
// quando a Amazon barra o Railway, pela extensao Captura Tica no Chrome do
// operador (paginas-amazon.js). Sem pagina = nada muda (fluxo antigo).
const _pdpRecente = new Map();             // asin -> { em, html } (ultima leitura de PDP)
const PDP_RECENTE_MS = 2 * 60000;
const _cuponsPaginaCache = new Map();      // asin -> { em, r }
const CUPONS_PAGINA_TTL_MS = 15 * 60000;
const RE_MARCA_CUPONS = 'id="promoPriceBlockMessage_feature_div"';

function blocoCuponsAmazonLido(html) {
  const i = html.indexOf(RE_MARCA_CUPONS);
  return i >= 0 && html.length > i + 40000;
}

const _ENT = { nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', aacute: 'á', eacute: 'é', iacute: 'í',
  oacute: 'ó', uacute: 'ú', atilde: 'ã', otilde: 'õ', acirc: 'â', ecirc: 'ê', ocirc: 'ô', agrave: 'à', ccedil: 'ç',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Atilde: 'Ã', Otilde: 'Õ', Ccedil: 'Ç', uuml: 'ü' };
function textoDeHtml(s) {
  return String(s || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&([a-zA-Z]+);/g, (m, n) => _ENT[n] ?? m)
    .replace(/\s+/g, ' ').trim();
}
const numBrl = s => Number(String(s).replace(/\./g, '').replace(',', '.'));

/**
 * Cupons do bloco promoPriceBlockMessage. Devolve [] quando a pagina tem o
 * produto e nao tem cupom; null quando nem e a pagina do produto.
 */
export function extrairCuponsPaginaAmazon(html) {
  const s = String(html || '');
  if (!s.includes('id="productTitle"') && !s.includes(RE_MARCA_CUPONS)) return null;
  const i0 = s.indexOf(RE_MARCA_CUPONS);
  if (i0 < 0) return [];
  // O bloco termina no proximo widget (feature_div) que nao e ele.
  const resto = s.slice(i0, i0 + 80000);
  const fimRel = resto.slice(40).search(/<div id="[a-zA-Z0-9]+_feature_div"/);
  const bloco = fimRel >= 0 ? resto.slice(0, fimRel + 40) : resto;
  const saida = [];
  const vistos = new Set();
  for (const m of bloco.matchAll(/id="greenBadge([A-Za-z0-9_]+)"/g)) {
    const k = m[1];
    const ini = m.index;
    const fimDone = bloco.indexOf('id="doneMessage' + k + '"', ini);
    const fimProx = bloco.indexOf('id="greenBadge', ini + 20);
    const corte = [fimDone, fimProx].filter(x => x > ini).sort((a, b) => a - b)[0];
    // Corta no '<' da tag do marcador seguinte, para nao sobrar "<span" solto.
    const fim = corte != null ? bloco.lastIndexOf('<', corte) : Math.min(bloco.length, ini + 4000);
    // O selo comeca no '>' do proprio label.
    const trecho = bloco.slice(bloco.indexOf('>', ini) + 1, fim);
    const texto = textoDeHtml(trecho).replace(/\b(Ver itens participantes|Comprar itens eleg[ií]veis|Termos)\b/gi, '').replace(/\s+/g, ' ').trim();
    if (!texto) continue;
    const codigo = (texto.match(/c[oó]digo\s+(?:promocional\s+)?([A-Z0-9][A-Z0-9_-]{3,24})\b/) || texto.match(/:\s*([A-Z0-9][A-Z0-9_-]{3,24})\b/) || [])[1] || null;
    const pct = (texto.match(/(\d{1,2})\s*%/) || [])[1];
    const valorM = texto.match(/(?:cupom|economize|desconto de)\s*(?:de\s*)?R\$\s*([\d.]+(?:,\d{2})?)/i) || texto.match(/^R\$\s*([\d.]+(?:,\d{2})?)/);
    const minimoM = texto.match(/(?:acima de|a partir de|m[ií]nimo de|compras? de)\s*R\$\s*([\d.]+(?:,\d{2})?)/i);
    // Teto do DESCONTO ("15% limitado a R$ 40"), so em cupom percentual. "Em
    // produtos ate R$ X" / "compras ate R$ X" e teto do produto, nao entra aqui.
    const tetoM = texto.match(/(?:limitad[oa]\s+a|limite\s+de|desconto\s+m[aá]ximo\s+de|m[aá]ximo\s+de)\s*R\$\s*([\d.]+(?:,\d{2})?)/i)
      || texto.match(/at[eé]\s*R\$\s*([\d.]+(?:,\d{2})?)\s*(?:de\s+desconto|off)\b/i);
    const c = {
      codigo,
      tipo: pct ? 'pct' : (valorM ? 'valor' : null),
      valor: pct ? Number(pct) : (valorM ? numBrl(valorM[1]) : null),
      minimo: minimoM ? numBrl(minimoM[1]) : null,
      teto: pct && tetoM && numBrl(tetoM[1]) > 0 ? numBrl(tetoM[1]) : null,
      soApp: /s[oó]\s+no\s+app/i.test(texto),
      primeiraCompra: /primeira compra/i.test(texto),
      prime: /exclusivo\s+prime/i.test(texto),
      salvar: /salve o cupom/i.test(texto),
      texto: texto.slice(0, 200),
    };
    // Cupom preso a forma de pagamento (NuPay, Pix, cartao de um banco): nao
    // vale para qualquer cliente. Em 19/11/2026 o BLACKNUPAY20 (20% pagando
    // com NuPay) entrou sozinho em ~135 ofertas da Amazon que nao o citavam e
    // fez o preco "da loja" ficar 20% abaixo do post — dezenas presas na fila.
    c.pagamento = meioDePagamentoDoCupom(c.codigo, texto);
    const chave = (c.codigo || '') + '|' + c.texto;
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    saida.push(c);
  }
  return saida;
}

// Meio de pagamento exigido pelo cupom, pelo codigo ou pelo texto do selo.
// Devolve o nome para a linha IMPORTANTE ou null.
const MEIOS_PAGAMENTO = [
  [/NU\s*PAY/i, 'NuPay'], [/NUBANK/i, 'Nubank'], [/PIX/i, 'Pix'], [/MERCADO\s*PAGO/i, 'Mercado Pago'],
  [/PICPAY/i, 'PicPay'], [/ITA[UÚ]/i, 'cartão Itaú'], [/BRADESCO/i, 'cartão Bradesco'], [/SANTANDER/i, 'cartão Santander'],
  [/\bINTER\b/i, 'Banco Inter'], [/\bC6\b/i, 'C6 Bank'], [/\bELO\b/i, 'cartão Elo'], [/\bVISA\b/i, 'cartão Visa'],
  [/MASTER\s*CARD/i, 'Mastercard'], [/AMEX|AMERICAN EXPRESS/i, 'American Express'],
  // Ampliada em 07/12/2026: o PORTO15OFF (so com cartao Porto Bank) entrou
  // sozinho em 319 ofertas da Amazon porque Porto nao estava na lista.
  [/\bPORTO(?:\s+BANK|\s+SEGURO)?\b/i, 'cartão Porto Bank'],
  [/BANCO\s+DO\s+BRASIL|\bBB\b|OUROCARD/i, 'cartão Banco do Brasil'],
  [/\bCAIXA(?:\s+ECON[OÔ]MICA)?\b(?!\s+(?:de|d[oa]s?)\b)/i, 'cartão Caixa'],
  [/SICREDI/i, 'cartão Sicredi'], [/SICOOB/i, 'cartão Sicoob'], [/\bBTG\b/i, 'cartão BTG'],
  [/\bXP\b/i, 'cartão XP'], [/PAG\s*BANK|PAG\s*SEGURO/i, 'PagBank'], [/\bSAFRA\b/i, 'cartão Safra'],
  [/\bBRB\b/i, 'cartão BRB'], [/BANRISUL/i, 'cartão Banrisul'], [/\bNEON\b/i, 'Neon'],
  [/DIGIO/i, 'Digio'], [/HIPERCARD/i, 'Hipercard'], [/CREDICARD/i, 'Credicard'],
];
// Nome do meio de pagamento colado no CODIGO (ELO20OFF, PORTO15OFF). Nomes
// longos/distintivos casam por substring no codigo sem separadores; nomes
// curtos/ambiguos so como trecho alfabetico inteiro (ELO casa ELO20OFF, mas
// nao ELETRO10 nem MODELO15; VISA nao casa VISAO20; INTER nao casa INTERNET10).
const MEIOS_CODIGO_SUBSTRING = [
  ['NUPAY', 'NuPay'], ['NUBANK', 'Nubank'], ['MERCADOPAGO', 'Mercado Pago'], ['PICPAY', 'PicPay'],
  ['ITAU', 'cartão Itaú'], ['BRADESCO', 'cartão Bradesco'], ['SANTANDER', 'cartão Santander'],
  ['MASTERCARD', 'Mastercard'], ['AMEX', 'American Express'], ['PORTO', 'cartão Porto Bank'],
  ['SICREDI', 'cartão Sicredi'], ['SICOOB', 'cartão Sicoob'], ['PAGBANK', 'PagBank'], ['PAGSEGURO', 'PagBank'],
  ['OUROCARD', 'cartão Banco do Brasil'], ['HIPERCARD', 'Hipercard'], ['CREDICARD', 'Credicard'],
  ['BANRISUL', 'cartão Banrisul'], ['SAFRA', 'cartão Safra'], ['DIGIO', 'Digio'], ['PIX', 'Pix'],
];
const MEIOS_CODIGO_TRECHO = {
  ELO: 'cartão Elo', VISA: 'cartão Visa', INTER: 'Banco Inter', BB: 'cartão Banco do Brasil',
  XP: 'cartão XP', BTG: 'cartão BTG', CAIXA: 'cartão Caixa', BRB: 'cartão BRB', NEON: 'Neon',
  MASTER: 'Mastercard',
};
function meioDePagamentoNoCodigo(codigo) {
  const up = String(codigo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  if (!up) return null;
  const junto = up.replace(/[^A-Z0-9]/g, '');
  for (const [nomeCod, nome] of MEIOS_CODIGO_SUBSTRING) if (junto.includes(nomeCod)) return nome;
  for (const trecho of up.split(/[^A-Z]+/)) if (trecho && MEIOS_CODIGO_TRECHO[trecho]) return MEIOS_CODIGO_TRECHO[trecho];
  if (/(^|[^A-Z0-9])C6(?![0-9])/.test(up)) return 'C6 Bank';
  return null;
}
export function meioDePagamentoDoCupom(codigo, texto) {
  const t = String(texto || '');
  const peloCodigo = meioDePagamentoNoCodigo(codigo);
  if (peloCodigo) return peloCodigo;
  // Selo que fala em cartao/banco conta como meio de pagamento, mesmo sem nome
  // conhecido. Cartao-presente, vale-presente e cartao de memoria nao contam.
  const tSemPresente = t.replace(/cart(?:[aã]o|[oõ]es)[\s-]+(?:presentes?|de\s+mem[oó]ria)|vales?[\s-]+presentes?/gi, ' ');
  const porPagamento = /pagando com|pagamento (?:com|via|no|pelo)|pague com|forma de pagamento|no cart[aã]o|cart[aã]o de cr[eé]dito/i.test(t)
    || /cart[aã]o|cart[oõ]es|\bbank\b|\bbanco\b/i.test(tSemPresente);
  if (porPagamento) {
    for (const [re, nome] of MEIOS_PAGAMENTO) if (re.test(t)) return nome;
  }
  return porPagamento ? 'forma de pagamento indicada na página' : null;
}

/** Cupom que vale para qualquer cliente: tem codigo e desconto, nao e 1a compra, Prime nem preso a pagamento. */
function cupomPaginaUtil(c) {
  return !!(c && c.codigo && c.tipo && c.valor > 0 && !c.primeiraCompra && !c.prime);
}

/**
 * Le os cupons da pagina do produto. { ok:true, cupons, fonte } com a pagina
 * lida (cupons pode ser []), { ok:false, motivo } sem pagina. Cache de 15 min.
 */
export async function lerCuponsPaginaAmazon(asin, { forcar = false } = {}) {
  if (!/^[A-Z0-9]{10}$/.test(String(asin || ''))) return { ok: false, motivo: 'asin inválido' };
  if (E().cfg.lerCuponsPaginaAmazon === false) return { ok: false, motivo: 'desligado na config' };
  const c = _cuponsPaginaCache.get(asin);
  if (!forcar && c && Date.now() - c.em < CUPONS_PAGINA_TTL_MS) return c.r;
  let r = null;
  // 1. A pagina que a leitura do a vista acabou de baixar.
  const rec = _pdpRecente.get(asin);
  if (rec && Date.now() - rec.em < PDP_RECENTE_MS) {
    const cs = extrairCuponsPaginaAmazon(rec.html);
    if (cs) r = { ok: true, cupons: cs, fonte: 'pdp' };
  }
  // 2. Baixa agora pelo Railway (fora da pausa de bloqueio do a vista).
  if (!r && Date.now() >= _avistaPausaAte) {
    try {
      const html = await baixarPaginaProduto(asin);
      const cs = html ? extrairCuponsPaginaAmazon(html) : null;
      if (cs) r = { ok: true, cupons: cs, fonte: 'railway' };
    } catch (e) { /* cai na extensao */ }
  }
  // 3. Extensao no Chrome do operador.
  if (!r) {
    const pg = await pedirPaginaAmazon('https://www.amazon.com.br/dp/' + asin, { motivo: 'cupons' });
    const cs = pg && !pg.semProduto ? extrairCuponsPaginaAmazon(pg.html) : null;
    if (cs) r = { ok: true, cupons: cs, fonte: 'extensao' };
  }
  if (!r) r = { ok: false, motivo: 'página indisponível' };
  _cuponsPaginaCache.set(asin, { em: r.ok ? Date.now() : Date.now() - CUPONS_PAGINA_TTL_MS + 3 * 60000, r });
  if (_cuponsPaginaCache.size > 500) _cuponsPaginaCache.delete(_cuponsPaginaCache.keys().next().value);
  if (r.ok) console.log('[CUPOM-AMZ] ' + asin + ' (' + r.fonte + '): '
    + (r.cupons.length ? r.cupons.map(x => (x.codigo || '?') + ' ' + (x.valor ?? '?') + (x.tipo === 'pct' ? '%' : '') + (x.soApp ? ' app' : '') + (x.primeiraCompra ? ' 1a' : '') + (x.prime ? ' prime' : '') + (x.pagamento ? ' pag' : '') + (x.teto ? ' teto ' + x.teto : '')).join(', ') : 'sem cupom'));
  return r;
}

// Codigos que o post cita como cupom: "cupom X", "cupom: X", "código: `X`",
// "use o código X", "cód. X" e qualquer token em caixa alta entre crases.
const RE_CODIGO_POST = /(?:\bcupo(?:m|ns)|\bc[oó]d(?:igo|\.)?(?:\s+promocional)?)\s*(?:de\s+desconto\s*)?[:\-]?\s*(?:e|eh|é|de|do|da)?\s*[`*_"'“”]*([A-Z0-9][A-Z0-9._-]{3,29})\b/gi;
function citaPalavraComoCodigo(texto, codUp) {
  const t = String(texto || '');
  const esc = codUp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reRotulo = new RegExp('(?:\\bcupo(?:m|ns)|\\bc[oó]d(?:igo|\\.)?(?:\\s+promocional)?)\\s*(?:de\\s+desconto\\s*)?[:\\-]?\\s*(?:é\\s*)?[`*_"\'“”]*' + esc + '(?![A-Za-z0-9])', 'i');
  const m = t.match(reRotulo);
  // O codigo precisa estar em caixa alta no proprio texto ("cupom desconto" e
  // frase, "cupom DESCONTO" e codigo).
  if (m && m[0].slice(-codUp.length) === codUp) return true;
  return new RegExp('`' + esc + '`').test(t);
}

const RE_CODIGO_EMOJI = /(?:\u{1F39F}|\u{1F3AB})\uFE0F?[ \t]*[`*_]*([A-Z0-9][A-Z0-9._-]{3,29})[`*_]*[ \t]*(?=\r?\n|$)/gu;
const PALAVRAS_NAO_CODIGO_EMOJI = new Set(['CUPOM', 'CUPONS', 'CODIGO', 'OFERTA', 'OFERTAS', 'VALOR', 'IMPERDIVEL', 'INGRESSO', 'INGRESSOS']);

export function codigosCitadosNoPost(texto) {
  const t = String(texto || '');
  const achados = new Set();
  for (const m of t.matchAll(RE_CODIGO_POST)) {
    const bruto = m[1], codigo = bruto.toUpperCase();
    if (PALAVRAS_NAO_CODIGO.has(codigo)) continue;
    if (bruto !== codigo && !/\d/.test(codigo)) continue;
    achados.add(codigo);
  }
  for (const m of t.matchAll(/`([A-Z0-9][A-Z0-9._-]{3,29})`/g)) {
    if (!PALAVRAS_NAO_CODIGO.has(m[1])) achados.add(m[1]);
  }
  // Codigo sozinho na linha do emoji de cupom, sem a palavra "cupom"
  // (03/12/2026, #61514: o PPV Promocoes escreve so "\u{1F39F}\uFE0F IMPERDIVEL30" e o
  // codigo passava como nao citado). Conservador: caixa alta, token unico ate o
  // fim da linha e fora das palavras que nao sao codigo.
  for (const m of t.matchAll(RE_CODIGO_EMOJI)) {
    if (PALAVRAS_NAO_CODIGO.has(m[1]) || PALAVRAS_NAO_CODIGO_EMOJI.has(m[1])) continue;
    achados.add(m[1]);
  }
  return [...achados];
}

/**
 * Cupom da pagina para uma oferta capturada. Devolve
 *   { cupom:{codigo, desconto, citado, pagina:true, soApp, salvar}, importante }
 *   { ausente:[codigos] }  o post cita codigo(s) que a pagina lida nao tem
 *   null                   sem pagina, sem cupom util ou nada a fazer
 */
export async function cupomDaPaginaAmazon(p, texto) {
  if (!p || p.loja !== 'Amazon' || !p.asin || !(p.preco > 0)) return null;
  const lido = await lerCuponsPaginaAmazon(p.asin);
  if (!lido?.ok) return null;
  const citados = codigosCitadosNoPost(texto);
  // Cruza o cupom da pagina com o cadastro da base (26/11/2026). O selo da
  // Amazon nem sempre mostra o minimo: o BLACK150 (R$ 150 acima de R$ 1.499,
  // restrito na base) apareceu na pagina so como "R$ 150" e zerou o preco de
  // duas ofertas nos grupos.
  const valePelaBase = c => {
    const reg = c.codigo ? cupomPorCodigo('Amazon', c.codigo) : null;
    if (!reg) return true;
    if (cupomRestrito(reg) && !citados.includes(String(c.codigo).toUpperCase())) return false;
    if (Number(reg.minimo) > 0 && p.preco < Number(reg.minimo)) return false;
    if (Number(reg.maximo) > 0 && p.preco > Number(reg.maximo)) return false;
    return true;
  };
  const uteis = lido.cupons.filter(cupomPaginaUtil)
    .filter(c => !(c.minimo > 0) || p.preco >= c.minimo)
    // Cupom em reais que cobre o preco inteiro nunca e real: e minimo de
    // pedido que a pagina nao mostrou.
    .filter(c => c.tipo === 'pct' || Number(c.valor) < p.preco)
    .filter(valePelaBase);
  // Teto do desconto (07/12/2026): o do selo; sem ele, o 'limite' do cadastro
  // na base. O PORTO15OFF (teto R$ 40) chegou a dar R$ 164,87 num frigobar.
  const tetoDe = c => {
    if (c.tipo !== 'pct') return 0;
    if (Number(c.teto) > 0) return Number(c.teto);
    const reg = c.codigo ? cupomPorCodigo('Amazon', c.codigo) : null;
    return reg && Number(reg.limite) > 0 ? Number(reg.limite) : 0;
  };
  const descontoDe = c => {
    if (c.tipo !== 'pct') return Math.min(c.valor, p.preco);
    const d = Math.round(p.preco * c.valor) / 100;
    const teto = tetoDe(c);
    return teto > 0 ? Math.min(d, teto) : d;
  };
  let escolhido = null;
  if (citados.length) {
    escolhido = uteis.find(c => citados.includes(String(c.codigo).toUpperCase())) || null;
    // Cupom exclusivo Prime que o PROPRIO post cita (03/12/2026, #61514: post
    // R$ 56,62 com IMPERDIVEL30, loja R$ 80,88): a pagina confirma o codigo, a
    // oferta sai com o preco com cupom e a linha IMPORTANTE avisa da condicao.
    // Sem citacao no post o cupom Prime continua de fora.
    if (!escolhido) {
      escolhido = lido.cupons
        .filter(c => c && c.prime && !c.primeiraCompra && c.codigo && c.tipo && c.valor > 0)
        .filter(c => !(c.minimo > 0) || p.preco >= c.minimo)
        .filter(c => c.tipo === 'pct' || Number(c.valor) < p.preco)
        .filter(valePelaBase)
        .find(c => citados.includes(String(c.codigo).toUpperCase())) || null;
    }
    if (!escolhido) {
      // Codigo citado que a pagina nao tem. So conta como "acabou" se nenhum
      // cupom da pagina (nem de 1a compra/Prime) tem esse codigo.
      const naPagina = new Set(lido.cupons.map(c => String(c.codigo || '').toUpperCase()));
      const ausentes = citados.filter(x => !naPagina.has(x));
      if (ausentes.length === citados.length) return { ausente: ausentes, fonte: lido.fonte };
      return null;
    }
  } else {
    // Sem codigo no post: so entra cupom que vale para qualquer cliente. Cupom
    // preso a forma de pagamento (NuPay, Pix, banco) fica de fora — so entra
    // quando o proprio post o cita (ramo de cima).
    escolhido = uteis.filter(c => !c.pagamento)
      .map(c => ({ c, d: descontoDe(c) })).sort((a, b) => b.d - a.d)[0]?.c || null;
  }
  if (!escolhido) return null;
  const desconto = descontoDe(escolhido);
  const teto = tetoDe(escolhido);
  if (!(desconto > 0) || desconto >= p.preco) return null;
  const importante = escolhido.prime
    ? 'Cupom exclusivo para membros Prime — insira o código na finalização da compra'
      + (escolhido.soApp ? ' (só no app da Amazon)' : '')
    : escolhido.pagamento
    ? 'Cupom válido pagando com ' + escolhido.pagamento + ' — insira o código na finalização da compra'
    : escolhido.soApp
    ? 'Válido só no app da Amazon — insira o código na finalização da compra'
    : escolhido.salvar ? 'Salve o cupom na página do produto antes de finalizar' : '';
  return {
    cupom: { codigo: escolhido.codigo, desconto, citado: citados.length > 0, generico: false,
             pagina: true, soApp: escolhido.soApp, salvar: escolhido.salvar,
             ...(escolhido.prime ? { prime: true } : {}),
             // Premissas para o cadastro na base (03/12/2026): minimo do selo e
             // condicoes que impedem o cadastro (pagamento, primeira compra).
             ...(Number(escolhido.minimo) > 0 ? { minimo: Number(escolhido.minimo) } : {}),
             ...(escolhido.pagamento ? { pagamento: escolhido.pagamento } : {}),
             ...(escolhido.primeiraCompra ? { primeiraCompra: true } : {}),
             ...(teto > 0 ? { teto } : {}),
             tipo: escolhido.tipo, valor: escolhido.valor },
    importante, fonte: lido.fonte,
  };
}

// ── FORMATACAO ────────────────────────────────────────────────────────────
// Segue exatamente o formato da aba Oferta do gerador, para a mensagem do robo
// ser indistinguivel da que voce escreve na mao.

function brl(n) {
  return Number(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function encurtarTitulo(t, max = 80) {
  if (!t || t.length <= max) return t || '';
  const corte = t.lastIndexOf(' ', max);
  return t.slice(0, corte > 40 ? corte : max) + '...';
}

export function formatarOfertaAmazon(p, opcoes = {}) {
  const cupom = opcoes.cupom || null;
  const tpl   = opcoes.template || templateDaLoja(p.loja);
  // Ponto unico onde o link entra na mensagem — e portanto o unico lugar que
  // precisa marcar o rastreio. `rastrear: false` serve ao preview de template,
  // que monta a mensagem com um produto de exemplo e nao deve sujar o ledger.
  const vars  = varsDoProduto(opcoes.rastrear === false ? p : comRastreio(p), cupom);
  // Gatilho digitado na extensao (ajustes da oferta) vence o padrao da config.
  if (!ajustesOfertaAtivos()?.gatilho && (opcoes.gatilho ?? E().cfg.gatilhoPadrao)) vars.gatilho = opcoes.gatilho ?? E().cfg.gatilhoPadrao;
  return renderTemplate(tpl?.corpo || TEMPLATE_PADRAO, vars);
}

// ── TEMPLATES POR LOJA ────────────────────────────────────────────────────
// O formato da mensagem deixa de ser codigo e passa a ser dado editavel. Cada
// loja tem o seu; quem nao tiver cai no '_padrao'. Sintaxe estilo Mustache:
//   {{var}}            insere o valor (vazio se ausente)
//   {{#var}}...{{/var}} so renderiza o bloco se var tiver valor
//   {{^var}}...{{/var}} so renderiza o bloco se var estiver vazia
// As condicionais existem porque sem elas a mensagem sai com "De: ~R$ ~" ou um
// selo de cupom orfao quando o campo nao veio da API.


// Funcao (nao const): o rodape vem da config editavel pelo painel, entao a
// semente do template padrao de um operador novo ja nasce com o convite DELE.
function templatePadrao() {
  const linhas = [
    '*{{titulo_curto}}*',
    '',
    'De: ~R$ {{preco_de}}~',
    'Por: R$ {{preco}}',
    '',
    '\uD83C\uDFAB *CUPOM* {{cupom}}',
    '\u26A0\uFE0F *IMPORTANTE* {{alerta}}',
    '',
    '\uD83D\uDED2 *LOJA* {{loja_upper}}',
    '',
    '\uD83D\uDD17 *LINK* {{link}}',
  ];
  const r = rodapeOferta(tenantAtual());
  if (r) linhas.push('', r);
  return linhas.join('\n');
}

// Template das mensagens de CUPOM. Ate aqui o formato do cupom era codigo fixo
// no server.js, entao o auto-envio do monitoramento e a aba Cupom do painel
// tinham cada um a sua copia do mesmo layout — e elas divergiam. Agora as duas
// renderizam ESTE corpo, editavel na aba Templates.
//
// O rodape faz parte do CORPO, como no template de oferta: o operador edita a
// mensagem inteira num lugar so. O campo "Rodape dos CUPONS" da aba
// Configuracoes e a semente deste corpo na primeira execucao.
function templateCupomPadrao() {
  const linhas = [
    '`\uD83D\uDEA8 {{gatilho}}`',
    '',
    '*\uD83D\uDEA8 Cupom de {{valor_str}} - {{loja}}*',
    '',
    '{{validade}}',
    '',
    '\uD83D\uDED2 *LOJA* {{loja_upper}}',
    '',
    '\uD83C\uDFF7\uFE0F *CUPOM* {{codigo}}',
    '',
    '\u26A0\uFE0F *IMPORTANTE* {{importante}}',
    '',
    '\u26A0\uFE0F *IMPORTANTE* {{aviso}}',
    '',
    '\uD83D\uDD17 *RESGATE O CUPOM AQUI* {{link}}',
  ];
  const r = rodapeCupom(tenantAtual());
  if (r) linhas.push('', r);
  return linhas.join('\n');
}

// ── LOTE DE CUPONS (uma mensagem, varios codigos) ────────────────────────────
// Canal de cupom quase sempre manda a lista inteira de uma loja numa mensagem
// so. Explodir isso em N disparos multiplicava o volume no grupo do cliente sem
// acrescentar informacao nenhuma. Sao DOIS templates: o item (repetido por
// cupom) e o envelope (cabecalho + {{itens}} + link unico da loja).
// Item que segue a condicao comum do cabecalho. Mesmo assim leva o teto util na
// linha de baixo: o teto depende do PERCENTUAL de cada cupom, entao dois cupons
// com o mesmo minimo e o mesmo limite tem tetos diferentes — subir isso para o
// cabecalho anunciaria o teto de um como se valesse para todos.
function templateCupomLoteItemPadrao() {
  return [
    '\uD83C\uDFF7\uFE0F *{{codigo}}* \u2014 {{valor_str}}',
    '{{teto_str}}',
  ].join('\n');
}

// Cupom que NAO segue a condicao comum da mensagem: carrega a propria regra na
// linha de baixo. Sem seta e na versao curta das condicoes — a seta so fazia
// sentido enquanto os itens vinham colados; com linha em branco separando cada
// cupom, o que esta embaixo do codigo ja e obviamente dele.
function templateCupomLoteItemExcecaoPadrao() {
  return [
    '\uD83C\uDFF7\uFE0F *{{codigo}}* \u2014 {{valor_str}}',
    '{{condicao_curta}}',
  ].join('\n');
}

function templateCupomLotePadrao() {
  const linhas = [
    '*\uD83D\uDEA8 {{qtd}} cupons \u2014 {{loja}}*',
    '',
    '{{condicao_comum}}',
    '',
    '{{itens}}',
    '',
    '\uD83D\uDED2 *LOJA* {{loja_upper}}',
    '',
    '\uD83D\uDD17 *RESGATE OS CUPONS AQUI* {{link}}',
  ];
  const r = rodapeCupom(tenantAtual());
  if (r) linhas.push('', r);
  return linhas.join('\n');
}

// Corpo da versao anterior, que exigia {{#var}}...{{/var}}. Serve so para
// reconhecer o padrao nao editado e migra-lo para a sintaxe simples — template
// que o operador ja customizou nao e tocado.
const TEMPLATE_PADRAO_LEGADO = [
  '*{{titulo_curto}}*', '', '{{#preco_de}}De: ~R$ {{preco_de}}~', '{{/preco_de}}Por: R$ {{preco}}',
  '{{#cupom}}', '\uD83C\uDFAB *CUPOM* {{cupom}}', '{{/cupom}}', '{{#alerta}}',
  '\u26A0\uFE0F *IMPORTANTE* {{alerta}}', '{{/alerta}}', '', '\uD83D\uDED2 *LOJA* {{loja_upper}}',
  '', '\uD83D\uDD17 *LINK* {{link}}', '',
  '`Convide seus amigos para entrar aqui no grupo:  ' + LINK_CONVITE_OFERTAS + '`',
].join('\n');


// Chaves reservadas: templates que nao pertencem a loja nenhuma. Sem este mapa
// '_padrao' virava 'padrao' (o replace come o underline) e o template salvo
// pelo painel ia parar num registro que nenhuma leitura consultava.
//   _padrao  fallback das ofertas de marketplace
//   _cupom   mensagem de cupom (auto-envio + aba Cupom)
//   _awin    ofertas vindas da rede Awin, quando a loja nao tem template proprio
const TPL_RESERVADOS = { padrao: '_padrao', cupom: '_cupom', awin: '_awin',
                          cupomlote: '_cupom_lote', cupomloteitem: '_cupom_lote_item',
                          cupomloteitemexcecao: '_cupom_lote_item_excecao' };

function chaveLoja(loja) {
  const k = (loja || '')
    .toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '') || '_padrao';
  return TPL_RESERVADOS[k] || k;
}

export function carregarTemplates() {
  try {
    if (existsSync(cT('templates.json'))) E().templates = JSON.parse(readFileSync(cT('templates.json'), 'utf-8'));
  } catch (e) { console.log('[TPL] Erro ao carregar templates:', e.message); E().templates = {}; }
  // Migracao do bug da chave: 'padrao' (sem underline) era onde o painel
  // gravava, '_padrao' era o que o pipeline lia. Quem estiver mais novo vence —
  // salvar no painel e nao ver efeito nenhum era o sintoma.
  const orfao = E().templates.padrao;
  if (orfao) {
    const dPadrao = new Date(orfao.atualizadoEm || 0).getTime() || 0;
    const dReal   = new Date((E().templates._padrao || {}).atualizadoEm || 0).getTime() || 0;
    if (!E().templates._padrao || dPadrao > dReal) E().templates._padrao = orfao;
    delete E().templates.padrao;
    salvarTemplates();
    console.log('[TPL] Chave orfa \'padrao\' migrada para \'_padrao\'.');
  }

  // Semeia o padrao na primeira execucao para o operador ter de onde partir.
  if (!E().templates._padrao) {
    E().templates._padrao = { nome: 'Padrão', corpo: templatePadrao(), usarLinkPreview: true,
                           atualizadoEm: new Date().toISOString() };
    salvarTemplates();
  } else if ((E().templates._padrao.corpo || '').trim() === TEMPLATE_PADRAO_LEGADO.trim()) {
    E().templates._padrao.corpo = templatePadrao();
    E().templates._padrao.atualizadoEm = new Date().toISOString();
    salvarTemplates();
    console.log('[TPL] Padrao migrado para a sintaxe sem condicionais.');
  }
  // Cupom e Awin nascem com o layout que o codigo usava antes de virarem
  // template, para ligar a novidade sem mudar nenhuma mensagem no ar.
  if (!E().templates._cupom) {
    E().templates._cupom = { nome: 'Cupom', corpo: templateCupomPadrao(), usarLinkPreview: false,
                             atualizadoEm: new Date().toISOString() };
    salvarTemplates();
  }
  // Lote de cupons: nasce com o layout equivalente ao do cupom unico, para o
  // agrupamento entrar sem o operador precisar escrever template nenhum.
  // versao 2: condicao comum sobe para o cabecalho e o item vira uma linha so.
  // A migracao existe porque a v1 chegou a ser semeada em producao — sem ela,
  // o template salvo continuaria repetindo a mesma frase de validade em cada
  // linha e a mudanca nao apareceria em mensagem nenhuma.
  const LOTE_VERSAO = 4;
  const semearLote = (chave, nome, corpo) => {
    const atual = E().templates[chave];
    if (atual && Number(atual.versaoLote || 1) >= LOTE_VERSAO) return;
    if (atual) console.log('[TPL] ' + chave + ' migrado para a versao ' + LOTE_VERSAO + ' do lote.');
    E().templates[chave] = { nome, corpo, usarLinkPreview: false,
                             versaoLote: LOTE_VERSAO, atualizadoEm: new Date().toISOString() };
    salvarTemplates();
  };
  semearLote('_cupom_lote', 'Cupom (lote)', templateCupomLotePadrao());
  semearLote('_cupom_lote_item', 'Cupom (lote) — item', templateCupomLoteItemPadrao());
  semearLote('_cupom_lote_item_excecao', 'Cupom (lote) — item com condição própria',
             templateCupomLoteItemExcecaoPadrao());
  if (!E().templates._awin) {
    E().templates._awin = { nome: 'Awin', corpo: (E().templates._padrao.corpo || templatePadrao()),
                            usarLinkPreview: true, atualizadoEm: new Date().toISOString() };
    salvarTemplates();
  }
  console.log('[TPL] ' + Object.keys(E().templates).length + ' template(s) carregado(s).');
  return E().templates;
}

function salvarTemplates() {
  try { writeFileSync(cT('templates.json'), JSON.stringify(E().templates, null, 2), 'utf-8');
    agendarPush(pT('templates.json')); }
  catch (e) { console.log('[TPL] Erro ao salvar templates:', e.message); }
}

export function listarTemplates() { return E().templates; }

export function templateDaLoja(loja) {
  return E().templates[chaveLoja(loja)] || E().templates._padrao;
}

/** Template proprio da loja, SEM cair no padrao. Quem precisa saber se a loja
 *  tem layout dedicado (a Awin, para decidir entre o dela e o da loja). */
export function templateProprioDaLoja(loja) {
  return E().templates[chaveLoja(loja)] || null;
}

/** Corpo das mensagens de cupom. Sempre devolve algo renderizavel. */
export function templateCupom() {
  return E().templates._cupom || { nome: 'Cupom', corpo: templateCupomPadrao() };
}

/** Envelope da mensagem de lote: cabecalho, {{itens}} e link unico da loja. */
export function templateCupomLote() {
  return E().templates._cupom_lote || { nome: 'Cupom (lote)', corpo: templateCupomLotePadrao() };
}

/** Bloco repetido por cupom dentro do lote (segue a condicao comum). */
export function templateCupomLoteItem() {
  return E().templates._cupom_lote_item || { nome: 'Cupom (lote) — item', corpo: templateCupomLoteItemPadrao() };
}

/** Bloco do cupom que foge da condicao comum e declara a propria. */
export function templateCupomLoteItemExcecao() {
  return E().templates._cupom_lote_item_excecao
      || { nome: 'Cupom (lote) — item com condição própria', corpo: templateCupomLoteItemExcecaoPadrao() };
}

/** Corpo das ofertas da rede Awin. Cai no padrao das ofertas se nao existir. */
export function templateAwin() {
  return E().templates._awin || E().templates._padrao || { nome: 'Awin', corpo: templatePadrao() };
}

export function salvarTemplate(loja, dados = {}) {
  const k = chaveLoja(loja);
  const anterior = E().templates[k] || {};
  E().templates[k] = {
    nome: dados.nome || anterior.nome || loja || 'Padrão',
    corpo: dados.corpo !== undefined ? dados.corpo : (anterior.corpo || TEMPLATE_PADRAO),
    usarLinkPreview: dados.usarLinkPreview !== undefined
      ? !!dados.usarLinkPreview
      : (anterior.usarLinkPreview !== false),
    atualizadoEm: new Date().toISOString(),
  };
  salvarTemplates();
  return E().templates[k];
}

export function removerTemplate(loja) {
  const k = chaveLoja(loja);
  if (k === '_padrao' || !E().templates[k]) return false;   // o padrao nunca some
  delete E().templates[k];
  salvarTemplates();
  return true;
}

export function renderTemplate(corpo, vars) {
  const vazio = v => v === null || v === undefined || v === '' || v === false;
  let out = String(corpo || '');

  // Condicionais explicitas seguem valendo para casos que a regra de linha nao
  // cobre (bloco de varias linhas, ou negacao com {{^var}}).
  out = out.replace(/\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, k, dentro) => vazio(vars[k]) ? '' : dentro);
  out = out.replace(/\{\{\^(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, k, dentro) => vazio(vars[k]) ? dentro : '');

  // Omissao automatica: uma linha que so contem variaveis vazias nao tem o que
  // dizer, entao sai inteira. Assim "De: ~R$ {{preco_de}}~" desaparece sozinho
  // quando nao ha preco de lista, sem o operador escrever condicional nenhuma.
  // Linha sem variavel e texto fixo e nunca some; linha com pelo menos uma
  // variavel preenchida e mantida.
  out = out.split('\n').filter(linha => {
    const usadas = (linha.match(/\{\{(\w+)\}\}/g) || []).map(t => t.slice(2, -2));
    if (!usadas.length) return true;
    return usadas.some(k => !vazio(vars[k]));
  }).join('\n');

  out = out.replace(/\{\{(\w+)\}\}/g, (_, k) => vazio(vars[k]) ? '' : String(vars[k]));
  return out.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

// ── SELO DE MENOR PRECO ──────────────────────────────────────────────────────
// Quem conhece a serie de precos e o monitor-precos.js, que ja importa este
// arquivo — importar de volta criaria ciclo. Por isso o monitor REGISTRA o
// provedor no boot e o template so pergunta: (asin, preco) -> dias | null.
let _provedorSelo = null;
export function registrarSeloPreco(fn) { _provedorSelo = typeof fn === 'function' ? fn : null; }
let _provedorQueda = null;
export function registrarSeloQueda(fn) { _provedorQueda = typeof fn === 'function' ? fn : null; }
// Selo da classe da oferta (20/11/2026): o monitor registra (asin, preco) ->
// { classe, descontoRealPct, motivo } pelas tres linhas de preco (cheio,
// patamar de promocao, minimo de 90 dias) e devolve null quando o selo esta
// desligado. Imperdivel/boa ganham uma marca na mensagem; o resto, nada.
let _provedorLinhas = null;
export function registrarSeloLinhas(fn) { _provedorLinhas = typeof fn === 'function' ? fn : null; }
function seloInfo(p, preco) {
  const vazio = { texto: '', normal: null };
  const chave = p?.chaveSerie || p?.asin;
  if (!_provedorLinhas || !chave || !Number.isFinite(preco) || preco <= 0) return vazio;
  try {
    const v = _provedorLinhas(String(chave), preco);
    if (!v || !v.texto) return vazio;
    return { texto: String(v.texto), normal: Number(v.normal) > 0 ? Number(v.normal) : null };
  } catch { return vazio; }
}
function seloDaOferta(p, preco) { return seloInfo(p, preco).texto; }
// "De" = preco normal do selo (21/11/2026, pedido do Davi): a mensagem do
// relogio Accutime saiu "De R$ 39,10 Por R$ 34,90" (o "De" da pagina) com
// "65% abaixo do preço normal" (normal R$ 101) — quem le ve 11% e acha falso.
// Quando o selo traz a %, o "De", a economia e o desconto passam a usar o
// mesmo preco normal. "De" digitado pelo operador na extensao vence.
function numeroBrl(s) {
  const n = Number(String(s ?? '').replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
function aplicarDeDoSelo(vars) {
  const normal = Number(vars.selo_normal);
  const fin = numeroBrl(vars.preco);
  if (!(normal > 0) || !(fin > 0) || normal <= fin) return vars;
  vars.preco_de = brl(normal);
  vars.economia = brl(normal - fin);
  vars.desconto = Math.round((1 - fin / normal) * 100);
  return vars;
}
// O selo tem linha propria no template ({{selo_oferta}}, logo abaixo do
// titulo — decisao do Davi em 21/11/2026). A linha do {{menor_preco}} fica com
// o recorde de dias ou o ultimo envio; so perde a "queda contra as ultimas
// semanas" quando o selo ja diz "N% abaixo do preço normal" (mesmo numero, outra base).
function juntarSelo(selo, resto) {
  if (selo && /abaixo do preço normal/.test(selo) && /abaixo do preço das últimas semanas/.test(resto || '')) return '';
  return resto || '';
}
function quedaHabitual(p, preco) {
  const chave = p?.chaveSerie || p?.asin;
  if (!_provedorQueda || !chave || !Number.isFinite(preco)) return null;
  try { const n = _provedorQueda(String(chave), preco); return Number.isFinite(n) && n > 0 ? n : null; }
  catch { return null; }
}
function diasMenorPreco(p, preco) {
  const chave = p?.chaveSerie || p?.asin;
  if (!_provedorSelo || !chave || !Number.isFinite(preco)) return null;
  try { const n = _provedorSelo(String(chave), preco); return Number.isFinite(n) && n > 0 ? n : null; }
  catch { return null; }
}

// ── COMPARACAO COM O ULTIMO ENVIO (out/2026) ─────────────────────────────────
// "R$ 24,62 mais barato que no último envio": o preco divulgado agora (com o
// cupom, sem o desconto a vista — a mesma base do historico de envios) contra o
// preco que o grupo viu da ultima vez que o produto saiu. Quem conhece o
// historico e o server.js, que registra o provedor no boot:
// (asin) -> { preco, em } | null. So entra quando a diferenca e real (2% e
// pelo menos R$ 1): empate ou centavos nao viram frase.
let _provedorUltimoEnvio = null;
export function registrarRefUltimoEnvio(fn) { _provedorUltimoEnvio = typeof fn === 'function' ? fn : null; }
const ULT_ENVIO_TOLERANCIA = 0.02;
const ULT_ENVIO_MIN_REAIS = 1;
function comparacaoUltimoEnvio(p, preco) {
  const vazio = { vs_ultimo_envio: '', ultimo_envio_preco: '', ultimo_envio_economia: '' };
  const chave = p?.asin;
  if (!_provedorUltimoEnvio || !chave || !Number.isFinite(preco) || preco <= 0) return vazio;
  let ref = null;
  try { ref = _provedorUltimoEnvio(String(chave)); } catch { return vazio; }
  const anterior = Number(ref?.preco);
  if (!Number.isFinite(anterior) || anterior <= 0) return vazio;
  const diff = Math.round((anterior - preco) * 100) / 100;
  if (preco > anterior * (1 - ULT_ENVIO_TOLERANCIA) || diff < ULT_ENVIO_MIN_REAIS) return vazio;
  return {
    vs_ultimo_envio: 'R$ ' + brl(diff) + ' mais barato que no último envio',
    ultimo_envio_preco: brl(anterior),
    ultimo_envio_economia: brl(diff),
  };
}

/** Variaveis disponiveis no template, a partir do produto ja normalizado. */
// ── AJUSTES DA OFERTA (extensao Captura Tica, disparo direto) ─────────────────
// O operador preenche na extensao os mesmos campos da aba "Criar oferta" do
// painel: gatilho, nome, De, Por (sem cupom), cupom digitado a mao (codigo +
// tipo + valor) e IMPORTANTE. Os ajustes valem para UMA montagem e chegam ate
// varsDoProduto por AsyncLocalStorage — assim todo formatador de loja (Amazon,
// ML, Shopee, Magalu, Awin) os aplica sem mudar a assinatura de nenhum deles, e
// duas montagens simultaneas nao se misturam. Campo ausente = valor do servidor;
// o link e o rastreio continuam sendo os do momento do envio.
export const ajustesOfertaCtx = new AsyncLocalStorage();
export function ajustesOfertaAtivos() { return ajustesOfertaCtx.getStore() || null; }
export function normalizarAjustesOferta(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  const txt = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const num = v => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
  };
  const r = {};
  const nome = txt(a.nome, 300);            if (nome) r.nome = nome;
  const gat = txt(a.gatilho, 200);          if (gat) r.gatilho = gat;
  const imp = txt(a.importante, 300);       if (imp) r.importante = imp;
  const de = num(a.precoDe);                if (de) r.precoDe = de;
  const por = num(a.preco);                 if (por) r.preco = por;
  if (a.cupom && typeof a.cupom === 'object') {
    const codigo = txt(a.cupom.codigo, 60).toUpperCase();
    if (codigo) {
      const tipo = a.cupom.tipo === 'reais' ? 'reais' : 'pct';
      let valor = num(a.cupom.valor);
      if (tipo === 'pct' && valor && valor >= 100) valor = null;
      r.cupom = { codigo, tipo, valor };
    }
  }
  return Object.keys(r).length ? r : null;
}
function aplicarAjustesVars(vars, p, cupom, aj) {
  if (aj.nome) { vars.titulo = aj.nome; vars.titulo_curto = aj.nome; }
  if (aj.gatilho) vars.gatilho = aj.gatilho;
  if (aj.importante) { vars.alerta = aj.importante; vars.importante = aj.importante; }
  if (aj.cupom) {
    vars.cupom = aj.cupom.codigo;
    vars.cupom_desconto = '';
  }
  // Preco: so recalcula quando o operador mexeu em algo que muda o numero.
  if (aj.preco || aj.precoDe || aj.cupom) {
    const base = aj.preco || Number(p.preco) || 0;
    let desc = 0;
    if (aj.cupom) {
      if (aj.cupom.valor) desc = aj.cupom.tipo === 'pct' ? base * aj.cupom.valor / 100 : aj.cupom.valor;
    } else if (cupom && Number(cupom.desconto) > 0) {
      desc = Number(cupom.desconto);
    }
    const final = Math.max(0, Math.round((base - desc) * 100) / 100);
    if (aj.preco || desc || aj.cupom) {
      vars.preco = brl(final);
      vars.preco_cheio = brl(base);
      if (desc > 0) vars.cupom_desconto = brl(desc);
      // A vista/parcelas foram calculados sobre o preco do servidor: com o
      // preco recalculado aqui eles mentiriam, entao as linhas somem.
      vars.preco_prazo = ''; vars.avista_str = ''; vars.parcelas_str = '';
    }
    const fin = aj.preco || desc || aj.cupom ? final : null;
    const deRef = aj.precoDe || (fin !== null ? (Number(p.precoDe) || 0) : 0);
    const finRef = fin !== null ? fin : Number(String(vars.preco).replace(/\./g, '').replace(',', '.'));
    if (aj.precoDe || fin !== null) {
      const ok = deRef > finRef;
      vars.preco_de = ok ? brl(deRef) : '';
      vars.economia = ok ? brl(deRef - finRef) : '';
      vars.desconto = ok ? Math.round((1 - finRef / deRef) * 100) : '';
    }
    if (aj.preco) {
      const n = diasMenorPreco(p, base), q = quedaHabitual(p, base);
      const queda = q ? q + '% abaixo do preço das últimas semanas' : '';
      vars.menor_preco_dias = n ? String(n) : '';
      vars.queda_habitual = queda;
    }
    // Comparacao com o ultimo envio: sobre o preco final recalculado (com o
    // cupom), a mesma base que o historico de envios guarda.
    Object.assign(vars, comparacaoUltimoEnvio(p, final));
    if (aj.preco) {
      const n = Number(vars.menor_preco_dias) || null;
      const s = seloInfo(p, final);
      vars.selo_oferta = s.texto;
      vars.selo_normal = s.normal ? String(s.normal) : '';
      vars.menor_preco = juntarSelo(vars.selo_oferta, n ? 'Menor preço dos últimos ' + n + ' dias' : (vars.queda_habitual || vars.vs_ultimo_envio));
    } else if (vars.menor_preco_veio_do_envio) {
      vars.menor_preco = juntarSelo(vars.selo_oferta, vars.vs_ultimo_envio);
    }
  }
  return vars;
}

export function varsDoProduto(p, cupom) {
  const vars = _varsDoProdutoBase(p, cupom);
  const aj = ajustesOfertaAtivos();
  const out = aj ? aplicarAjustesVars(vars, p, cupom, aj) : vars;
  return (aj && aj.precoDe) ? out : aplicarDeDoSelo(out);
}

function _varsDoProdutoBase(p, cupom) {
  const precoPrazo = cupom ? Math.max(0, p.preco - cupom.desconto) : p.preco;
  // O preco principal e o mesmo que a PDP mostra em destaque: o a vista. Sem
  // cupom usa o valor exato lido da pagina. Com cupom a pagina desconhece o
  // desconto, entao aplica o percentual sobre o preco ja descontado e TRUNCA os
  // centavos — e assim que a Amazon arredonda (100,04 x 0,72 = 72,0288 -> 72,02);
  // arredondar para cima anunciaria um centavo que o checkout nao cobra.
  const avista = (p.precoAVista && p.avistaPct)
    ? (cupom ? Math.floor(precoPrazo * (1 - p.avistaPct / 100) * 100) / 100 : p.precoAVista)
    : null;
  const precoFinal = avista ?? precoPrazo;
  // Com cupom e sem preco de lista, o preco cheio faz as vezes de valor riscado
  // — legitimo quando ele veio de fonte verificavel. Se veio do texto do grupo
  // (precoDeReferencia), o 'De' seria um numero que ninguem confirmou, entao fica vazio.
  const riscado = cupom
    ? (p.precoDe || (p.precoDeReferencia ? null : p.preco))
    : p.precoDe;
  const descTotal = (riscado && riscado > precoFinal)
    ? Math.round((1 - precoFinal / riscado) * 100)
    : p.desconto;

  // A linha IMPORTANTE e MANUAL. Ate aqui ela era calculada ("44% de desconto",
  // "Oferta relampago, termina em ..."), o que repetia numero que a mensagem ja
  // mostra e enchia a linha de aviso automatico. Agora so entra o que o operador
  // digitar; vazio faz a linha inteira sumir pela regra de omissao do
  // renderTemplate. 'p.importante' e a unica fonte.

  return {
    titulo: p.titulo || '',
    titulo_curto: encurtarTitulo(p.titulo),
    preco: brl(precoFinal),
    preco_cheio: brl(p.preco),
    // Vazias quando nao ha a vista, e a regra de omissao do renderTemplate faz
    // a linha inteira sumir — template com as duas linhas serve para as lojas
    // que nao tem desconto de meio de pagamento sem precisar de condicional.
    preco_prazo: avista && !p.avistaSemCondicao ? brl(precoPrazo) : '',
    avista_str: avista && !p.avistaSemCondicao ? ('\u00e0 vista no ' + (p.avistaMeios || 'Pix') + ' (' + p.avistaPct + '% off)') : '',
    parcelas_str: (!avista || p.avistaSemCondicao) ? ''
      : (p.avistaParcelas
          ? ('ou em at\u00e9 ' + p.avistaParcelas + 'x de R$ '
             + brl(Math.ceil(precoPrazo / p.avistaParcelas * 100) / 100)
             + ' sem juros (total R$ ' + brl(precoPrazo) + ')')
          // Sem a PDP nao sabemos em quantas vezes parcela, mas o valor a prazo
          // e o da API e precisa aparecer: sem ele a mensagem anuncia 72,02 sem
          // dizer que 100,04 e o que sai no cartao.
          : ('ou R$ ' + brl(precoPrazo) + ' parcelado no cart\u00e3o')),
    preco_de: (riscado && riscado > precoFinal) ? brl(riscado) : '',
    // Selo pela serie propria (nunca pelo 'de' da loja). Compara o preco SEM o
    // desconto de meio de pagamento: a serie guarda o preco da API, e comparar o
    // a vista com ela anunciaria um recorde que nao existe.
    ...(() => {
      const n = diasMenorPreco(p, precoPrazo);
      // Sem o selo de dias (serie curta ou ja houve preco menor), a mesma linha
      // mostra a queda contra o preco habitual — tambem pela serie propria.
      const q = quedaHabitual(p, precoPrazo);
      const queda = q ? q + '% abaixo do preço das últimas semanas' : '';
      // Sem recorde nem queda contra o habitual, a linha do selo ainda pode
      // dizer que esta mais barato que da ultima vez que o grupo viu o produto.
      const ult = comparacaoUltimoEnvio(p, precoPrazo);
      const doEnvio = !n && !queda && !!ult.vs_ultimo_envio;
      // Selo da classe (imperdivel/boa) sobre o preco com cupom, sem o a vista
      // — a mesma base da serie. Vai na frente da linha do {{menor_preco}}.
      const sInfo = seloInfo(p, precoPrazo);
      const selo = sInfo.texto;
      return { menor_preco: juntarSelo(selo, n ? 'Menor preço dos últimos ' + n + ' dias' : (queda || ult.vs_ultimo_envio)),
               selo_oferta: selo,
               selo_normal: sInfo.normal ? String(sInfo.normal) : '',
               menor_preco_dias: n ? String(n) : '',
               queda_habitual: queda,
               menor_preco_veio_do_envio: doEnvio ? '1' : '',
               ...ult };
    })(),
    desconto: descTotal > 0 ? descTotal : '',
    economia: (riscado && riscado > precoFinal) ? brl(riscado - precoFinal) : '',
    // 'codigo' direto vence 'reg.codigo': o cupom lido do anuncio pode nao ter
    // um registro unico (dois cupons de mesmo percentual viram "A ou B") e
    // precisa mandar o rotulo pronto para a mensagem.
    // Cupom sem codigo digitavel ocupa a mesma linha do template, com a
    // instrucao no lugar do codigo — nao ha o que copiar, mas o desconto existe
    // e some da mensagem se a linha for suprimida.
    // Cupom de resgate por link (Shopee, 09/11/2026): sem codigo, o que o
    // cliente precisa e o link — vai na propria linha CUPOM, para funcionar em
    // qualquer template que ja tenha {{cupom}}.
    cupom: cupom
      ? (cupom.resgate?.link
          ? (cupom.resgate.rotulo || 'Cupom') + ' — resgate antes de comprar: ' + cupom.resgate.link
          : cupom.semCodigo
          ? (cupom.naoResgatado
              ? 'Cupom disponível no anúncio — clique em aplicar na página do produto antes de finalizar'
              : cupom.segmentado
                ? 'Desconto de cupom disponível no anúncio para contas selecionadas — confira na página do produto se aparece para você'
                : 'Desconto de cupom já disponível no anúncio — resgate na página do produto')
          : (cupom.codigo || cupom.reg?.codigo || ''))
      : '',
    cupom_desconto: cupom ? brl(cupom.desconto) : '',
    cupom_rotulo: cupom?.resgate?.rotulo || '',
    link_cupom: cupom?.resgate?.link || '',
    alerta: String(p.importante || '').trim(),
    importante: String(p.importante || '').trim(),
    link: p.link || '',
    loja: p.loja || '',
    loja_upper: (p.loja || '').toUpperCase(),
    vendedor: p.vendedor || '',
    asin: p.asin || '',
    avaliacao: p.nota ? String(p.nota).replace('.', ',') : '',
    avaliacoes: p.avaliacoes || '',
    marca: p.marca || '',
  };
}

/** Lista para a UI montar os botoes de insercao. */
export const VARIAVEIS_TEMPLATE = [
  { chave:'titulo_curto',  desc:'Título do produto, cortado em 80 caracteres' },
  { chave:'titulo',        desc:'Título completo do produto' },
  { chave:'preco',         desc:'Preço final — o à vista quando houver, já com o cupom aplicado' },
  { chave:'preco_cheio',   desc:'Preço da API, sem o cupom' },
  { chave:'preco_prazo',   desc:'Preço a prazo (vazio quando não há desconto à vista)' },
  { chave:'avista_str',    desc:'Ex: "à vista no Pix ou NuPay (28% off)" — vazio quando não há' },
  { chave:'parcelas_str',  desc:'Ex: "ou em até 4x de R$ 25,01 sem juros (total R$ 100,04)"' },
  { chave:'preco_de',      desc:'Preço de lista (vazio quando não há)' },
  { chave:'menor_preco',   desc:'Ex: "Menor preço dos últimos 63 dias" — pela série do monitor; sem recorde, vira "42% abaixo do preço das últimas semanas" (queda ≥ 15% contra a mediana 30d); vazio sem nenhum dos dois' },
  { chave:'queda_habitual', desc:'Só a frase "42% abaixo do preço das últimas semanas" (vazia sem queda relevante)' },
  { chave:'selo_oferta',   desc:'Ex: "🔥 OFERTA IMPERDÍVEL" ou "✅ BOA OFERTA" — pelas três linhas de preço (preço normal, patamar de promoção, mínimo de 90 dias); fica numa linha própria abaixo do título. Vazio quando a oferta é comum ou sem histórico' },
  { chave:'menor_preco_dias', desc:'Só o número de dias do selo de menor preço' },
  { chave:'vs_ultimo_envio', desc:'Ex: "R$ 24,62 mais barato que no último envio" — contra o preço (com cupom) da última vez que o produto saiu nos grupos (até 60 dias); vazio sem queda de 2% e R$ 1. Também entra em {{menor_preco}} quando não há selo de dias nem queda contra o habitual' },
  { chave:'ultimo_envio_preco', desc:'Preço (com cupom) do último envio do produto, quando está mais barato agora' },
  { chave:'ultimo_envio_economia', desc:'Quanto está mais barato que no último envio, em R$' },
  { chave:'desconto',      desc:'Percentual total de desconto' },
  { chave:'economia',      desc:'Quanto o cliente economiza, em R$' },
  { chave:'cupom',         desc:'Código do cupom (vazio quando não há)' },
  { chave:'cupom_desconto',desc:'Valor do desconto do cupom, em R$' },
  { chave:'cupom_rotulo',  desc:'Só o valor do cupom de resgate por link — ex: "R$ 100 OFF" (vazio fora desse caso)' },
  { chave:'link_cupom',    desc:'Link (nosso) de resgate do cupom, quando a Shopee exige resgatar antes de comprar. Já vai dentro de {{cupom}}' },
  { chave:'alerta',        desc:'Linha IMPORTANTE — texto que VOCÊ digita; vazio some da mensagem' },
  { chave:'importante',    desc:'Mesmo conteúdo de {{alerta}}, com nome mais claro' },
  { chave:'link',          desc:'Link do produto com a sua tag de afiliado' },
  { chave:'loja',          desc:'Nome da loja' },
  { chave:'loja_upper',    desc:'Nome da loja em maiúsculas' },
  { chave:'vendedor',      desc:'Vendedor do anúncio' },
  { chave:'marca',         desc:'Marca do produto' },
  { chave:'avaliacao',     desc:'Nota média (ex: 4,5)' },
  { chave:'avaliacoes',    desc:'Quantidade de avaliações' },
  { chave:'asin',          desc:'Código ASIN do produto' },
];

/** Variaveis do template de CUPOM (a UI monta os botoes a partir daqui). */
export const VARIAVEIS_CUPOM = [
  { chave:'valor_str',  desc:'Desconto ja formatado — ex: "15%" ou "20 reais"' },
  { chave:'valor',      desc:'Só o número do desconto' },
  { chave:'loja',       desc:'Nome da loja' },
  { chave:'loja_upper', desc:'Nome da loja em maiúsculas' },
  { chave:'validade',   desc:'Frase das condições (mínimo, teto de produto, teto de desconto)' },
  { chave:'condicao_curta', desc:'Mesmas condições em versão enxuta — ex: "Acima de R$ 19 · bom para compras de até R$ 400 · desconto de até R$ 100"' },
  { chave:'teto_str',   desc:'Compra ideal + desconto máximo — ex: "Bom para compras de até R$ 400 e desconto de até R$ 100" (vazio quando não há limite de desconto)' },
  { chave:'codigo',     desc:'Código do cupom (vazio quando é cupom sem código)' },
  { chave:'importante', desc:'Aviso calculado do teto — ex: "Ideal para compras de até R$ 400 — desconto máximo de R$ 100."' },
  { chave:'aviso',      desc:'Observação livre digitada na aba Cupom' },
  { chave:'gatilho',    desc:'Chamada opcional no topo da mensagem' },
  { chave:'link',       desc:'Link de afiliado de resgate do cupom' },
  { chave:'minimo',     desc:'Valor mínimo de compra, só o número' },
  { chave:'maximo',     desc:'Teto de preço do produto elegível, só o número' },
  { chave:'limite',     desc:'Teto de desconto em R$, só o número' },
];

// Variaveis exclusivas do envelope do lote. O bloco de item usa VARIAVEIS_CUPOM,
// porque cada linha e um cupom normal renderizado.
export const VARIAVEIS_CUPOM_LOTE = [
  { chave:'itens',      desc:'Bloco com todos os cupons ja renderizados (um por cupom)' },
  { chave:'condicao_comum', desc:'Frase da condicao que vale para a maioria dos cupons da mensagem' },
  { chave:'qtd',        desc:'Quantidade de cupons na mensagem' },
  { chave:'codigos',    desc:'Codigos separados por virgula' },
  { chave:'loja',       desc:'Nome da loja' },
  { chave:'loja_upper', desc:'Nome da loja em maiusculas' },
  { chave:'link',       desc:'Link unico de afiliado da loja' },
  { chave:'gatilho',    desc:'Chamada opcional no topo da mensagem' },
];

// ── PIPELINE ──────────────────────────────────────────────────────────────

/**
 * Recebe o texto bruto de uma mensagem e devolve as ofertas prontas.
 * A API e a fonte da verdade: preco, estoque e desconto vem dela, nunca do
 * texto do grupo de origem — e o que evita repassar oferta que ja morreu.
 *
 * @param {string} texto
 * @param {object} opcoes  { gatilho: string }
 * Dedup e piso de desconto sao aplicados pelo chamador (server.js).
 * @returns {Promise<Array<{ produto, mensagem, descartadoPor? }>>}
 */
// ── MODO SEM API (conta de Associados sem elegibilidade) ──────────────────
// A Creators API so libera o catalogo depois das vendas qualificadas. Enquanto
// isso o getItems devolve 403 AssociateNotEligible — mas o LINK de afiliado
// nunca dependeu dela: amazon.com.br/dp/{ASIN}?tag={tag} rastreia igual. O que
// se perde e o enriquecimento (preco conferido, imagem, estoque, nota), e ai o
// caminho e o mesmo ja usado na Magalu: ler titulo e preco do TEXTO do grupo.
const API_INDISPONIVEL_MS = 30 * 60 * 1000;
let _apiIndisponivelAte = 0;
let _apiUltimoMotivo = null;

function marcarApiIndisponivel(status, corpo) {
  const primeiro = !apiAmazonIndisponivel();
  _apiIndisponivelAte = Date.now() + API_INDISPONIVEL_MS;
  _apiUltimoMotivo = 'HTTP ' + status + ' ' + String(corpo || '').slice(0, 120);
  if (primeiro) {
    console.warn('[MKT] Creators API indisponivel (' + _apiUltimoMotivo
      + ') — Amazon passa ao modo sem API por ' + (API_INDISPONIVEL_MS / 60000) + ' min.');
  }
}

export function apiAmazonIndisponivel() {
  return Date.now() < _apiIndisponivelAte;
}

export function estadoApiAmazon() {
  return { indisponivel: apiAmazonIndisponivel(), ate: _apiIndisponivelAte || null, motivo: _apiUltimoMotivo };
}

// FREIO DE DIVULGACAO NO MODO SEM API.
// Enquanto a conta nao fica elegivel, a divulgacao da Amazon sai por fora (a
// operacao decidiu usar outra ferramenta). O pipeline continua reconhecendo o
// link e resolvendo o ASIN — so nao publica. Ligar aqui exige apenas a variavel
// AMZ_DISPARO_SEM_API=on no Railway; quando a Creators API voltar, este freio
// deixa de valer sozinho, porque o caminho normal (com API) nem passa por ele.
export function disparoSemApiLiberado() {
  return String(process.env.AMZ_DISPARO_SEM_API || 'off').toLowerCase() === 'on';
}

// ASIN de sondagem: qualquer item estavel do catalogo serve, a sonda so olha o
// status HTTP. Configuravel para o dia em que este sair de linha.
const ASIN_SONDA = process.env.AMZ_ASIN_SONDA || 'B0CQXG17RL';

/**
 * Bate na Creators API para descobrir se a conta ja ficou elegivel. Nao lanca:
 * devolve { ok, status, motivo }. Em caso de sucesso limpa a marca de
 * indisponibilidade, e o pipeline volta ao caminho com API na hora.
 */
export async function sondarApiAmazon() {
  try {
    // Token proprio, sempre da conta de DIVULGACAO: e a elegibilidade dela que
    // esta sendo medida. Usar o getToken() daria o token da conta de leitura,
    // que responde 200 e faria a sonda mentir.
    const cid = credencialTsp('AMZ_CLIENT_ID'), csec = credencialTsp('AMZ_CLIENT_SECRET');
    if (!cid || !csec) return { ok: false, status: 0, motivo: 'credenciais de divulgacao ausentes' };
    const rt = await fetch(TOKEN_ENDPOINT, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials', client_id: cid,
                             client_secret: csec, scope: 'creatorsapi::default' }),
      signal: AbortSignal.timeout(15000),
    });
    if (!rt.ok) return { ok: false, status: rt.status, motivo: 'token: ' + (await rt.text()).slice(0, 150) };
    const token = (await rt.json()).access_token;
    const partnerTag = E().cfg.partnerTag || credencialTsp('AMZ_PARTNER_TAG');
    const res = await fetch(API_BASE + '/catalog/v1/getItems', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
                 'x-marketplace': MARKETPLACE },
      body: JSON.stringify({
        itemIds: [ASIN_SONDA], itemIdType: 'ASIN', marketplace: MARKETPLACE,
        partnerTag, partnerType: 'Associates', resources: ['itemInfo.title'],
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) {
      _apiIndisponivelAte = 0;
      _apiUltimoMotivo = null;
      return { ok: true, status: res.status };
    }
    const corpo = (await res.text()).slice(0, 200);
    // CUIDADO: _apiIndisponivelAte governa o caminho de LEITURA do catalogo.
    // Com contas separadas quem le e a conta de leitura, que responde 200 — o
    // 403 aqui e da conta de DIVULGACAO e nao diz nada sobre a leitura. Marcar
    // o estado global neste caso derrubaria o pipeline inteiro para o modo sem
    // API (e, com o freio ligado, faria a Amazon parar de gerar oferta).
    if (!contasAmazonSeparadas() && (res.status === 401 || res.status === 403)) {
      marcarApiIndisponivel(res.status, corpo);
    }
    return { ok: false, status: res.status, motivo: corpo };
  } catch (e) {
    return { ok: false, status: 0, motivo: e.message };
  }
}

// Preco do texto do grupo. Pega o MENOR valor plausivel (o post costuma trazer
// "de X por Y") e trata o maior como candidato a 'de', validado pelas mesmas
// travas das outras lojas.
function precoAmazonDoTexto(texto) {
  const achados = [...String(texto || '').matchAll(/R\$\s*([\d.]+,\d{2}|\d+)/gi)]
    .map(m => Number(m[1].replace(/\./g, '').replace(',', '.')))
    .filter(v => isFinite(v) && v > 0);
  if (!achados.length) return { preco: null, precoDe: null, precoDeFonte: null };
  const preco = Math.min(...achados);
  const maior = Math.max(...achados);
  const r = resolverPrecoDe({
    preco, rotulo: 'Amazon texto',
    candidatos: [{ fonte: FONTE_TEXTO, valor: maior > preco ? maior : null }],
  });
  return { preco, precoDe: r.precoDe, precoDeFonte: r.fonte };
}

// Titulo: primeira linha util do post (nao e URL, nao comeca com R$).
function tituloAmazonDoTexto(texto, asin) {
  const linha = String(texto || '').split('\n')
    .map(l => l.trim())
    .find(l => l && !/^https?:\/\//i.test(l) && !/^R\$/i.test(l) && l.length > 8);
  if (linha) return linha.replace(/^[*_~`]+|[*_~`]+$/g, '').slice(0, 140);
  return 'Oferta Amazon ' + asin;
}

/**
 * Pipeline Amazon sem Creators API. Mesmo contrato de saida do pipeline normal
 * (produto, cupom, precoFinal, mensagem), para os chamadores nao mudarem.
 *
 * O que NAO vem: imagem, estoque, nota, avaliacoes, vendedor e selo de deal.
 * O preco sai marcado com precoDeReferencia — nao foi conferido em fonte
 * verificavel — e por isso tambem nao alimenta a serie do monitor de precos.
 */
export async function processarTextoAmazonSemApi(texto, opcoes = {}) {
  const asins = await extrairAsins(texto);
  if (!asins.length) return [];

  const { preco, precoDe, precoDeFonte } = precoAmazonDoTexto(texto);
  const saida = [];
  const liberado = disparoSemApiLiberado();

  for (const asin of asins) {
    // Freio ligado: reconhece e registra, mas nao publica. O descarte aparece
    // no log do radar como qualquer outro, entao da para ver o volume que a
    // Amazon traria se a divulgacao estivesse ligada por aqui.
    if (!liberado) {
      saida.push({ produto: { asin, loja: 'Amazon', preco: preco ?? null },
                   descartadoPor: 'Amazon sem API: divulgação desligada neste servidor (AMZ_DISPARO_SEM_API=off)' });
      continue;
    }
    // Sem preco a mensagem sairia com "Por: R$ " vazio. Mesma regra das demais
    // lojas: nao publica. Vale ainda mais aqui, porque estas vao direto ao ar.
    if (!preco) {
      saida.push({ produto: { asin, loja: 'Amazon' },
                   descartadoPor: 'sem preço identificável no texto do grupo (modo sem API)' });
      continue;
    }

    const p = {
      asin,
      titulo: tituloAmazonDoTexto(texto, asin),
      marca: '',
      imagemUrl: null,
      link: linkAmazonComTag(asin),
      preco,
      precoTexto: 'R$ ' + preco.toFixed(2).replace('.', ','),
      precoDe,
      precoDeTexto: precoDe ? 'R$ ' + precoDe.toFixed(2).replace('.', ',') : null,
      precoDeFonte: precoDeFonte || null,
      desconto: (precoDe && precoDe > preco) ? Math.round((1 - preco / precoDe) * 100) : 0,
      disponivel: true,            // sem fonte para conferir estoque
      vendedor: null,
      ehDeal: false, dealTermina: null,
      nota: null, avaliacoes: null,
      loja: 'Amazon',
      precoDeReferencia: true,     // preco veio do texto, nao de fonte verificavel
      semApi: true,
    };

    const cupom = melhorCupom(p.loja, p.preco, texto);
    saida.push({
      produto: p,
      cupom: cupom ? { codigo: cupom.reg.codigo, desconto: cupom.desconto, citado: cupom.citado,
                       generico: !!cupom.generico } : null,
      precoFinal: cupom ? Math.max(0, p.preco - cupom.desconto) : p.preco,
      precoDeReferencia: true,
      // A operacao decidiu publicar Amazon sem espera de aprovacao enquanto a
      // conta nao fica elegivel. Este campo e o que o gate de auto-envio le —
      // a Magalu segue indo para a fila, porque nao o marca.
      autoEnvioMesmoSemVerificar: true,
      mensagem: formatarOfertaAmazon(p, { ...opcoes, cupom }),
    });
  }
  return saida;
}

export async function processarTextoAmazon(texto, opcoes = {}) {
  // Conta sem elegibilidade: nem tenta a API, vai direto ao modo sem API.
  if (apiAmazonIndisponivel()) return processarTextoAmazonSemApi(texto, opcoes);

  const asins = await extrairAsins(texto);
  if (!asins.length) return [];

  const itens = await buscarProdutos(asins);
  // A chamada acima pode ter acabado de descobrir o 403: cai para o modo sem
  // API na mesma mensagem, em vez de perder a oferta e so acertar na proxima.
  if (!itens.length && apiAmazonIndisponivel()) return processarTextoAmazonSemApi(texto, opcoes);
  const saida = [];

  for (const item of itens) {
    const p = normalizar(item);

    if (!p.preco)      { saida.push({ produto: p, descartadoPor: 'sem preço disponível' }); continue; }
    if (!p.disponivel) { saida.push({ produto: p, descartadoPor: 'produto esgotado' }); continue; }

    // O a vista nao existe na API: vem da PDP e, quando ela e barrada, do texto
    // do proprio post. Depois dos descartes de proposito — pagina de produto
    // esgotado nao tem preco para ler.
    await comPrecoAVista(p, texto);
    // Piso de desconto e deduplicacao NAO ficam mais aqui: subiram para o gate
    // central de processarRadarMarketplace (server.js), que vale para todas as
    // lojas. Este pipeline e reusado por /mkt/montar e /mkt/testar, onde quem
    // escolheu o produto foi o operador — ali nada pode ser barrado.

    // A API devolve sempre o preco de tabela; o cupom vem da base alimentada
    // pelo pipeline de cupons e e aplicado aqui sobre esse preco cheio.
    let cupom = melhorCupom(p.loja, p.preco, texto);
    if (cupom) {
      console.log('[MKT] ' + p.asin + ' + cupom ' + cupom.reg.codigo +
        ' (-R$ ' + cupom.desconto.toFixed(2) + ')' +
        (cupom.citado ? ' [citado no texto]' : ' [ultimo da loja — texto cita cupom sem codigo]'));
    }
    // Sem cupom da base: o cupom que a propria pagina do produto declara
    // (18/11/2026). Codigo citado no post que sumiu da pagina = cupom acabou.
    let cupomPaginaAusente = null;
    if (!cupom && !opcoes.semCupomPagina) {
      try {
        const cp = await cupomDaPaginaAmazon(p, texto);
        if (cp?.cupom) {
          cupom = cp.cupom;
          if (cp.importante && !String(p.importante || '').trim()) p.importante = cp.importante;
          console.log('[MKT] ' + p.asin + ' + cupom da pagina ' + cupom.codigo + ' (-R$ ' + cupom.desconto.toFixed(2) + ')'
            + (cupom.soApp ? ' [so no app]' : '') + (cupom.prime ? ' [exclusivo Prime]' : '') + (cupom.citado ? ' [citado no texto]' : ' [nao citado no post]') + ' via ' + cp.fonte);
        } else if (cp?.ausente) {
          cupomPaginaAusente = cp.ausente;
          console.log('[MKT] ' + p.asin + ' post cita ' + cp.ausente.join(', ') + ' e a pagina nao tem o cupom (via ' + cp.fonte + ')');
        }
      } catch (e) { console.warn('[CUPOM-AMZ] ' + p.asin + ': ' + e.message); }
    }
    saida.push({
      produto: p,
      cupom: cupom ? { codigo: cupom.codigo || cupom.reg?.codigo, desconto: cupom.desconto, citado: cupom.citado,
                       generico: !!cupom.generico,
                       ...(cupom.pagina ? { pagina: true, soApp: !!cupom.soApp, salvar: !!cupom.salvar, ...(cupom.prime ? { prime: true } : {}),
                                            ...(cupom.minimo > 0 ? { minimo: cupom.minimo } : {}), ...(cupom.pagamento ? { pagamento: cupom.pagamento } : {}),
                                            ...(cupom.primeiraCompra ? { primeiraCompra: true } : {}), tipo: cupom.tipo, valor: cupom.valor } : {}) } : null,
      ...(cupomPaginaAusente ? { cupomPaginaAusente } : {}),
      precoFinal: cupom ? Math.max(0, p.preco - cupom.desconto) : p.preco,
      // Preco que a mensagem realmente anuncia. Quem le isto para comparar com
      // o preco declarado no post precisa do numero publicado, nao do a prazo.
      precoAnunciado: precoAnunciadoDe(p, cupom),
      mensagem: formatarOfertaAmazon(p, { ...opcoes, cupom }),
    });
  }
  return saida;
}

carregarRadarConfig();
semearMonitorDasFontes();
carregarTemplates();

// ── VITRINE ───────────────────────────────────────────────────────────────
// Produtos que o operador quer manter a mao para disparar quando sair um cupom
// bom. Guarda so link, ASIN e nome: preco, estoque e desconto sao consultados
// no disparo, porque preco salvo envelhece e anunciar preco velho e o erro que
// esse pipeline inteiro existe para evitar.


export function carregarVitrine() {
  try { if (existsSync(cT('vitrine.json'))) E().vitrine = JSON.parse(readFileSync(cT('vitrine.json'), 'utf-8')); }
  catch (e) { console.log('[VITRINE] Erro ao carregar:', e.message); E().vitrine = {}; }
  return E().vitrine;
}
function salvarVitrine() {
  try { writeFileSync(cT('vitrine.json'), JSON.stringify(E().vitrine, null, 2), 'utf-8');
    agendarPush(pT('vitrine.json')); }
  catch (e) { console.log('[VITRINE] Erro ao salvar:', e.message); }
}

// O slug da URL da Amazon ja traz o nome do produto
// (/Carrinho-Eletrico-Infantil-Maxi-Toys/dp/B0FPT9JLMX), entao da para gravar um
// nome legivel sem gastar uma chamada de API no cadastro.
function nomeDoSlug(url) {
  try {
    // Precisa ser o pathname: casar na URL inteira faria o host virar "nome"
    // em links no formato /dp/ASIN, que nao tem slug.
    const m = new URL(url).pathname.match(/^\/([^\/]+)\/dp\//i);
    if (!m) return '';
    return decodeURIComponent(m[1]).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  } catch (e) { return ''; }
}

/**
 * Resolve uma linha colada pelo operador. Aceita "nome | link" ou so o link.
 * Faz apenas o trabalho de rede necessario para achar o ASIN (encurtador);
 * nao consulta a Creators API.
 */
export async function resolverLinhaVitrine(linha) {
  const bruto = String(linha || '').trim();
  if (!bruto) return null;

  let nomeManual = '', url = bruto;
  const sep = bruto.match(/^(.*?)\s*[|;]\s*(https?:\/\/\S+)$/);
  if (sep) { nomeManual = sep[1].trim(); url = sep[2].trim(); }
  else {
    const m = bruto.match(REGEX_URL_AMAZON);
    if (!m) return { erro: 'sem link da Amazon', linha: bruto };
    url = m[0].replace(/[)\]}.,;!]+$/, '');
    REGEX_URL_AMAZON.lastIndex = 0;
  }

  let asin = asinDeUrl(url), destino = url;
  if (!asin) {
    try { destino = await resolverEncurtador(url); asin = asinDeUrl(destino); }
    catch (e) { /* segue para o fallback por HTML */ }
  }
  if (!asin) {
    const r = await asinPorHtml(destino);
    if (r?.asin) { asin = r.asin; if (r.canonical) destino = r.canonical; }
  }
  if (!asin) return { erro: 'não foi possível identificar o produto', linha: bruto };

  const nome = nomeManual || nomeDoSlug(destino) || nomeDoSlug(url) || ('Produto ' + asin);
  return { asin, nome, url: destino, loja: 'Amazon' };
}

export function listarVitrine() {
  return Object.values(E().vitrine).sort((a, b) => (a.nome || '').localeCompare(b.nome || '', 'pt-BR'));
}

const NOME_PROVISORIO = /^Produto [A-Z0-9]{10}$/;

export function salvarItemVitrine(item) {
  if (!item?.asin) return null;
  const anterior = E().vitrine[item.asin];

  // Um nome provisorio nunca sobrescreve um nome bom: o mesmo produto colado por
  // dois formatos de link (um com slug, outro encurtado) perderia o nome legivel.
  let nome = item.nome !== undefined ? item.nome : (anterior?.nome || '');
  if (NOME_PROVISORIO.test(nome) && anterior?.nome && !NOME_PROVISORIO.test(anterior.nome)) {
    nome = anterior.nome;
  }

  E().vitrine[item.asin] = {
    asin: item.asin,
    nome,
    url: item.url || anterior?.url || '',
    loja: item.loja || anterior?.loja || 'Amazon',
    // Shopee identifica o produto por (shopId, itemId), nao por um codigo unico
    // como o ASIN — os dois precisam sobreviver no cadastro.
    shopId: item.shopId || anterior?.shopId || null,
    itemId: item.itemId || anterior?.itemId || null,
    // Awin: o item guarda DOIS enderecos — 'url' e o link de afiliado que vai na
    // mensagem e 'urlProduto' e a pagina original da loja, que e o que permite
    // reconsultar o preco no instante do disparo.
    urlProduto: item.urlProduto || anterior?.urlProduto || null,
    advertiserId: item.advertiserId || anterior?.advertiserId || null,
    // Preco de cadastro. Magalu e Awin usam isto como plano B quando a loja
    // bloqueia a releitura no disparo — e o campo nunca era gravado, entao o
    // plano B nunca existiu: o item era sempre descartado pedindo um preco que
    // nao havia como informar. 'precoEm' data o valor para o TTL poder vencê-lo.
    preco:   item.preco   !== undefined ? (item.preco   === null ? null : Number(item.preco))   : (anterior?.preco   ?? null),
    precoDe: item.precoDe !== undefined ? (item.precoDe === null ? null : Number(item.precoDe)) : (anterior?.precoDe ?? null),
    precoEm: item.preco !== undefined && item.preco !== null
      ? (item.precoEm || new Date().toISOString())
      : (anterior?.precoEm || null),
    cupom: item.cupom !== undefined ? (item.cupom || null) : (anterior?.cupom || null),
    // Quem colocou este item aqui. Vazio = cadastro manual (o caso historico).
    // 'epc' = cadastrado sozinho pelo monitor a partir do desempenho real, e e
    // o que permite o teto do automatico nao consumir a curadoria manual.
    origemSemeadura: item.origemSemeadura || anterior?.origemSemeadura || null,
    // GRUPO DE PRODUTO. Itens com o mesmo grupo sao O MESMO produto fisico em
    // lojas diferentes. Existe porque a melhor oferta migra de loja: monitorar
    // so a Amazon e nao ver a semana em que o ML esta 20% abaixo.
    //
    // O agrupamento e MANUAL (quem cadastra passa os links juntos), e isso e uma
    // vantagem: o erro classico do comparador e casar automaticamente produtos
    // que nao sao o mesmo — voltagem diferente, kit com 2 em vez de 1 — e
    // anunciar preco de outro item.
    grupo: item.grupo !== undefined
      ? (String(item.grupo || '').trim() || null)
      : (anterior?.grupo || null),
    // NICHO CURADO. Declarado por quem cadastrou, nao adivinhado pelo titulo.
    // Preenchido = o operador garante que este produto E deste nicho, e o
    // classificador deixa de ter voto: e o sinal mais forte que existe, porque
    // veio de um humano que escolheu o produto para um grupo especifico.
    // Vazio = comportamento historico (classificador decide pelo titulo).
    // Passar '' (string vazia) LIMPA a curadoria; undefined preserva.
    nicho: item.nicho !== undefined
      ? (String(item.nicho || '').trim() || null)
      : (anterior?.nicho || null),
    // Ultima vez que este produto foi DIVULGADO. E o relogio da vigilancia
    // automatica de preco: decide a camada de varredura (quente/fria) e o
    // expurgo. Distinto de 'ultimoDisparo', que so conta disparo do monitor.
    divulgadoEm: item.divulgadoEm !== undefined
      ? (item.divulgadoEm || null)
      : (anterior?.divulgadoEm || null),
    // ETIQUETA livre do operador (ex.: "Promo Marca X"): agrupa produtos de uma
    // campanha para filtrar na base e montar a lista. Nao muda envio nenhum.
    // '' limpa; undefined preserva.
    etiqueta: item.etiqueta !== undefined
      ? (String(item.etiqueta || '').trim().slice(0, 60) || null)
      : (anterior?.etiqueta || null),
    criadoEm: anterior?.criadoEm || new Date().toISOString(),
    atualizadoEm: new Date().toISOString(),
    ultimoDisparo: anterior?.ultimoDisparo || null,
  };
  salvarVitrine();
  return E().vitrine[item.asin];
}

export function removerItemVitrine(asin) {
  if (!E().vitrine[asin]) return false;
  delete E().vitrine[asin];
  salvarVitrine();
  return true;
}

export function marcarDisparo(asin) {
  if (E().vitrine[asin]) { E().vitrine[asin].ultimoDisparo = new Date().toISOString(); salvarVitrine(); }
}

export function itemVitrine(asin) { return E().vitrine[asin] || null; }

/** Itens que compartilham o mesmo grupo (o mesmo produto em varias lojas). */
export function itensDoGrupo(grupo) {
  const g = String(grupo || '').trim();
  if (!g) return [];
  return Object.values(E().vitrine).filter(i => String(i.grupo || '').trim() === g);
}

/**
 * Monta as mensagens de uma lista de ASINs no momento do disparo: consulta a
 * Creators API agora, aplica o cupom (o informado no disparo tem prioridade
 * sobre o vinculado ao produto) e renderiza o template da loja.
 * Devolve { prontos, descartados } — nada e enviado aqui.
 */
export async function montarOfertasVitrine(asins, codigoCupom = null, opcoes = {}) {
  const itens = await buscarProdutos(asins);
  const prontos = [], descartados = [];
  const achados = new Set();

  for (const item of itens) {
    const p = normalizar(item);
    achados.add(p.asin);
    const salvo = E().vitrine[p.asin];
    // Link sem slug entra como "Produto ASIN"; o disparo e a primeira vez que
    // temos o titulo real, entao aproveita para gravar.
    let nome = salvo?.nome || p.titulo;
    if (salvo && NOME_PROVISORIO.test(nome) && p.titulo) {
      nome = p.titulo; salvarItemVitrine({ asin: p.asin, nome });
    }

    if (!p.preco)      { descartados.push({ asin:p.asin, nome, motivo:'sem preço disponível' }); continue; }
    if (!p.disponivel) { descartados.push({ asin:p.asin, nome, motivo:'produto esgotado' }); continue; }

    await comPrecoAVista(p);

    // Cupom do disparo vence o vinculado; sem nenhum dos dois, vai sem cupom.
    // 'auto' e escolha automatica, nao ordem: o cupom que o operador vinculou ao
    // produto vence o automatico. Cupom fixo do disparo vence tudo; 'nenhum' sai
    // sem cupom mesmo quando o item tem vinculo.
    const semCupom = codigoCupom === 'nenhum';
    const codigo = semCupom ? null
                 : (codigoCupom && codigoCupom !== 'auto') ? codigoCupom
                 : (salvo?.cupom || codigoCupom);
    let cupom = null, avisoCupom = null;
    // 'auto': escolhe sozinho o melhor cupom da loja que atenda o preco deste
    // produto — um cupom de R$10 acima de R$40 entra num produto de R$50 e nao
    // entra num de R$30, produto a produto.
    if (codigo === 'auto') {
      const m = melhorCupomAplicavel(p.loja, p.preco);
      if (m) cupom = { reg: m.reg, desconto: m.desconto, citado: true };
      else avisoCupom = 'nenhum cupom vigente se aplica a R$ ' + brl(p.preco);
    } else if (codigo) {
      const reg = cupomPorCodigo(p.loja, codigo);
      if (!reg)                   avisoCupom = 'cupom ' + codigo + ' não está na base';
      else if (!cupomVigente(reg)) avisoCupom = 'cupom ' + codigo + ' expirado ou inativo';
      else {
        const desconto = calcularDesconto(reg, p.preco);
        if (desconto > 0) cupom = { reg, desconto, citado: true };
        else {
          const regra = Number(reg.maximo) > 0 && p.preco > reg.maximo
            ? ' (vale só até R$ ' + brl(reg.maximo) + ')'
            : (reg.minimo != null ? ' (mínimo R$ ' + brl(reg.minimo) + ')' : '');
          avisoCupom = 'cupom ' + codigo + ' não se aplica a R$ ' + brl(p.preco) + regra;
        }
      }
    }

    prontos.push({
      asin: p.asin, nome, produto: p,
      cupom: cupom ? { codigo: cupom.reg.codigo, desconto: cupom.desconto } : null,
      avisoCupom,
      precoFinal: cupom ? Math.max(0, p.preco - cupom.desconto) : p.preco,
      precoAnunciado: precoAnunciadoDe(p, cupom),
      // rastrear:false = previa (monitor de precos): nao ocupa etiqueta do pool.
      mensagem: formatarOfertaAmazon(p, { cupom, rastrear: opcoes.rastrear }),
    });
  }

  for (const a of asins) {
    if (!achados.has(a)) {
      descartados.push({ asin:a, nome:E().vitrine[a]?.nome || a, motivo:'produto não retornado pela API' });
    }
  }
  return { prontos, descartados };
}

carregarVitrine();

// ── RASTREIO DE DESEMPENHO POR PRODUTO ──────────────────────────────────────
// Objetivo: saber, produto a produto, quantos cliques e quantas vendas cada
// oferta gerou — sem trocar o dominio do link (o cliente continua vendo
// amazon.com.br / shopee.com.br, que e o que sustenta a taxa de clique).
//
// Cada loja expoe uma granularidade diferente, entao a marcacao muda de forma:
//
//   Amazon  Nao ha relatorio por link, so por ID de rastreamento — e a conta
//           tem teto de 100 IDs. A saida e um POOL rotativo: cada produto pega
//           um ID emprestado no dia do disparo e o par (id + data) vira a chave
//           que identifica o produto no relatorio. O ID volta pro pool depois.
//   Shopee  sub_id1 e texto livre e sem teto: o ref e deterministico a partir
//           do proprio item, entao o mesmo produto acumula cliques ao longo do
//           tempo em vez de recomecar do zero a cada disparo.
//   ML      O link curto de afiliado nao aceita parametro extra sem risco de
//           quebrar a atribuicao. Nao mexemos na URL: o registro do disparo
//           fica no ledger e o coletor casa por MLB no relatorio por link.
//
// O ledger (rastreio.json) e a fonte de verdade da traducao ref -> produto.
// Sem ele o relatorio da Amazon e ilegivel, porque 'tsp007-20' sozinho nao
// diz nada. Por isso ele e sincronizado com o repo de dados.

const RASTREIO_PADRAO = { pool: [], cursor: 0, atribuicoes: [], atualizadoEm: null,
                          poolMl: [], mapaMl: {} };

// Quantos dias de atribuicao ficam no arquivo. O relatorio da Amazon so e
// consultavel retroativamente por alguns meses e o coletor varre uma janela
// curta; guardar mais que isso so engorda o JSON.
const RASTREIO_RETENCAO_DIAS = 120;

export function carregarRastreio() {
  try {
    if (existsSync(cT('rastreio.json'))) {
      E().rastreio = { ...RASTREIO_PADRAO, ...JSON.parse(readFileSync(cT('rastreio.json'), 'utf-8')) };
    } else E().rastreio = { ...RASTREIO_PADRAO };
  } catch (e) {
    console.log('[RASTREIO] Erro ao carregar:', e.message);
    E().rastreio = { ...RASTREIO_PADRAO };
  }
  return E().rastreio;
}

function rastreio() {
  if (!E().rastreio) carregarRastreio();
  return E().rastreio;
}

function salvarRastreio() {
  const r = rastreio();
  r.atualizadoEm = new Date().toISOString();
  const limite = Date.now() - RASTREIO_RETENCAO_DIAS * 86400000;
  r.atribuicoes = (r.atribuicoes || []).filter(a => new Date(a.ts || a.data).getTime() >= limite);
  try {
    writeFileSync(cT('rastreio.json'), JSON.stringify(r), 'utf-8');   // compacto desde 17/11/2026: o arquivo (~9 MB) sobe inteiro ao GitHub
    agendarPush(pT('rastreio.json'));
  } catch (e) { console.log('[RASTREIO] Erro ao salvar:', e.message); }
}

/** Pool de IDs de rastreamento da Amazon (criados a mao no painel Associados). */
export function listarPoolRastreio() {
  const r = rastreio();
  return { pool: [...(r.pool || [])], cursor: r.cursor || 0 };
}

// O pool so aceita ID no formato que a Amazon emite. Um ID com erro de digitacao
// nao existe na conta: o link sai sem afiliado valido e a comissao daquele
// disparo se perde — por isso a validacao e recusa, nao normalizacao.
const RE_TAG_AMAZON = /^[a-z0-9][a-z0-9-]{1,40}-\d{2}$/i;

export function salvarPoolRastreio(tags) {
  const limpos = [], recusados = [];
  for (const t of (Array.isArray(tags) ? tags : [])) {
    const v = String(t || '').trim().toLowerCase();
    if (!v) continue;
    if (!RE_TAG_AMAZON.test(v)) { recusados.push(v); continue; }
    if (!limpos.includes(v)) limpos.push(v);
  }
  const r = rastreio();
  r.pool = limpos;
  if ((r.cursor || 0) >= limpos.length) r.cursor = 0;
  salvarRastreio();
  return { pool: limpos, recusados };
}

function hojeSP() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

// ── TAGS DO MERCADO LIVRE ───────────────────────────────────────────────────
//
// O ML nao aceita tag arbitraria: createLink devolve error_code 109 ("Tag is
// not associated with this affiliate") para qualquer valor que nao exista na
// conta. O modelo, entao, e o mesmo da Amazon — um pool de tags criadas a mao
// no painel de afiliados — com uma diferenca importante: aqui a tag NAO gira
// por dia. Ela e grudada no produto e fica: o relatorio do ML nao separa por
// data de disparo, entao reciclar tag entre produtos misturaria resultados que
// nunca mais poderiam ser separados.
//
// Pool vazio = comportamento anterior, byte por byte: link sai com a tag padrao
// da conta e o ledger guarda o ref deterministico. Nada muda ate alguem POSTar
// tags reais em /rastreio/pool-ml.


// ── POOL DE ETIQUETAS DO MERCADO LIVRE ────────────────────────────────────
//
// Modelo por CATEGORIA, nao por produto — e a diferenca que faz o rastreio do
// ML sobreviver ao proprio catalogo.
//
// A tentacao e copiar a Amazon: um identificador por produto. Na Amazon isso
// funciona porque a tag GIRA por dia (o relatorio separa por data), entao 150
// tags cobrem 150 produtos por dia, para sempre. No ML o relatorio nao separa
// por data: a tag teria de ficar grudada no produto e nunca mais poderia ser
// reusada. Medido em 180 dias de operacao real, o ML vendeu ~2.000 produtos
// distintos e 87% deles venderam UMA unidade — um pool por produto queimaria
// cada etiqueta num item que nunca mais se repete e esgotaria em semanas.
//
// Por categoria a etiqueta e infinitamente reutilizavel e a medicao MELHORA com
// o tempo em vez de fragmentar. E responde a pergunta que importa: quanto cada
// nicho rende por clique gasto.
//
// A etiqueta precisa existir na conta de afiliado (criada a mao em
// /afiliados/adminlabel). Etiqueta inventada faz o createLink devolver
// error_code 109; o link e refeito com a tag da conta — perde-se a
// segmentacao daquele item, nunca a comissao.

export function listarPoolMl() {
  const r = rastreio();
  const mapa = r.tagsMlPorCategoria || {};
  return {
    // Compat: o painel antigo lia `pool` como lista simples.
    pool: [...new Set(Object.values(mapa).filter(Boolean))],
    porCategoria: { ...mapa },
    categorias: Object.keys(mapa).length,
  };
}

/**
 * Grava o mapa categoria -> etiqueta. Aceita tanto o objeto novo quanto a
 * lista antiga (que vira apenas um conjunto de etiquetas sem vinculo, para
 * nao quebrar chamada existente).
 */
export function salvarPoolMl(entrada) {
  const recusados = [];
  const mapa = {};

  const limpar = (v) => {
    const s = String(v || '').trim().toLowerCase();
    if (!s) return null;
    // O ML aceita SO letras e numeros na etiqueta — sem hifen, sem underscore.
    // Validar aqui evita descobrir isso pelo error_code 109 em producao.
    if (!/^[a-z0-9]{2,30}$/.test(s)) { recusados.push(s); return null; }
    return s;
  };

  if (entrada && typeof entrada === 'object' && !Array.isArray(entrada)) {
    for (const [cat, tag] of Object.entries(entrada)) {
      const t = limpar(tag);
      if (t) mapa[String(cat || '').trim()] = t;
    }
  } else if (Array.isArray(entrada)) {
    for (const t of entrada) limpar(t);
  }

  const r = rastreio();
  r.tagsMlPorCategoria = mapa;
  // Mapa por produto do modelo antigo nao vale mais nada: some para nao ficar
  // um resto de dado que ninguem le e todo mundo tem medo de apagar.
  delete r.mapaMl;
  delete r.poolMl;
  salvarRastreio();
  return { porCategoria: mapa, recusados };
}

/**
 * Etiqueta do ML para este produto, escolhida pela CATEGORIA classificada.
 * Devolve null quando nao ha mapa ou a categoria nao tem etiqueta — e o
 * chamador cai na tag da conta, que e o comportamento historico.
 *
 * Recebe a categoria pronta: quem dispara ja classificou o produto para
 * decidir o roteamento por trilha, e classificar de novo aqui gastaria
 * trabalho para chegar no mesmo lugar.
 */
export function tagMlDoProduto(asin, categoria) {
  const mapa = rastreio().tagsMlPorCategoria || {};
  if (!Object.keys(mapa).length) return null;
  const cat = String(categoria || '').trim();
  return mapa[cat] || mapa[''] || null;
}

function atribuicaoDoDia(asin, data) {
  return (rastreio().atribuicoes || []).find(a => a.asin === asin && a.data === data) || null;
}

// Ref deterministico para lojas sem teto de identificador. Mesmo produto =
// mesmo sub_id sempre, entao o relatorio acumula em vez de fragmentar.
export function refDeterministico(asin) {
  return String(asin || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
}

// Proximo ID livre do pool. Contagem continua 1..N com volta ao inicio: o que
// separa um produto do outro no relatorio e o par (id + data), entao reciclar
// so e problema se o mesmo ID cair duas vezes no MESMO dia — e isso a busca
// abaixo impede, pulando quem ja foi usado hoje. Pool esgotado no dia devolve
// null e o link sai com a tag padrao da conta (perde o rastreio, nao a venda).
function proximaTagAmazon(data) {
  const r = rastreio();
  const pool = r.pool || [];
  if (!pool.length) return null;
  const usadasHoje = new Set((r.atribuicoes || []).filter(a => a.data === data).map(a => a.ref));
  for (let i = 0; i < pool.length; i++) {
    const idx = ((r.cursor || 0) + i) % pool.length;
    const tag = pool[idx];
    if (usadasHoje.has(tag)) continue;
    r.cursor = (idx + 1) % pool.length;
    return tag;
  }
  return null;
}

/**
 * Marca o produto para rastreio e devolve { ref, link }.
 * Idempotente por (asin, dia): chamar duas vezes no mesmo dia — o preview do
 * gerador e o disparo de verdade, por exemplo — devolve a mesma marcacao e
 * nao consome um segundo ID do pool.
 */
export function refDoDisparo(p) {
  if (!p || !p.asin) return null;
  const loja = String(p.loja || '').toLowerCase();
  const data = hojeSP();

  const ja = atribuicaoDoDia(p.asin, data);
  if (ja) return ja.ref;

  let ref = null;
  if (loja.includes('amazon')) ref = proximaTagAmazon(data);
  else if (loja.includes('shopee')) ref = refDeterministico(p.asin);
  // ML: com pool configurado, o ref E a tag que foi para o createLink — e o que
  // vai permitir o coletor casar o relatorio de volta no produto. Sem pool,
  // continua o ref deterministico interno, que so serve de chave local.
  // ML: o ref e a etiqueta do NICHO que foi para o createLink — e o que permite
  // o coletor casar o relatorio de etiquetas de volta na categoria. `p.categoria`
  // e preenchida por quem classificou o produto para o roteamento por trilha;
  // sem ela cai no balde geral e, sem mapa nenhum, no ref deterministico interno.
  else if (loja.includes('mercado')) ref = tagMlDoProduto(p.asin, p.categoria) || refDeterministico(p.asin);
  else ref = refDeterministico(p.asin); // demais lojas: so registra, nao altera a URL

  rastreio().atribuicoes.push({
    ref, data, asin: p.asin, loja: p.loja || '',
    nome: p.titulo || '', preco: p.preco ?? null,
    ts: new Date().toISOString(),
  });
  salvarRastreio();
  return ref;
}

/** Injeta a marcacao na URL, preservando dominio e caminho do produto. */
export function aplicarRefNoLink(url, loja, ref) {
  if (!url || !ref) return url;
  const l = String(loja || '').toLowerCase();
  try {
    const u = new URL(url);
    if (l.includes('amazon')) {
      // Tag valida so vem do pool; sem ela a URL fica exatamente como veio da
      // API (que ja traz a tag padrao da conta).
      if (!RE_TAG_AMAZON.test(ref)) return url;
      u.searchParams.set('tag', ref);
      return u.toString();
    }
    if (l.includes('shopee')) {
      u.searchParams.set('sub_id1', ref);
      return u.toString();
    }
    // Mercado Livre, Magalu e Awin: parametro extra pode quebrar a atribuicao
    // da rede. A URL sai intacta e o vinculo fica so no ledger.
    return url;
  } catch { return url; }
}

/** Produto com o link ja marcado — usado na hora de montar a mensagem. */
export function comRastreio(p) {
  try {
    const ref = refDoDisparo(p);
    if (!ref) return p;
    const link = aplicarRefNoLink(p.link, p.loja, ref);
    return link === p.link ? p : { ...p, link };
  } catch (e) {
    // Rastreio e acessorio: se falhar, a oferta sai sem marcacao, nunca sem link.
    console.log('[RASTREIO] Falha ao marcar produto:', e.message);
    return p;
  }
}

/** Ledger para o coletor de comissoes traduzir (ref + data) -> produto. */
/**
 * Reparo do ledger: troca o `asin` das atribuicoes cujo id ficou sendo a URL
 * curta do ML em vez do MLB/MLBU.
 *
 * A origem foi radar-ml.js linha 879, que usava idDeUrl() — regex que so casa
 * MLB+digitos — com fallback `|| r.link`. Produto do catalogo unificado (MLBU)
 * devolvia null e o meli.la ia parar no campo asin. Em agosto foram 15 de 84
 * atribuicoes ML.
 *
 * A ETIQUETA (`ref`) nao e tocada: ela vem de tagMlDoProduto(asin, categoria),
 * que decide pela CATEGORIA e nao pelo asin, entao ela ja estava correta. O que
 * quebrou foi so a volta do relatorio para o produto, que casa por asin.
 *
 * @param {Object} mapa  { 'https://meli.la/xxx': 'MLBU123456' }
 * @returns {{ reparadas:number, semMapa:number }}
 */
export function repararAsinAtribuicoes(mapa = {}, { simular = false } = {}) {
  const r = rastreio();
  let reparadas = 0, semMapa = 0;
  for (const a of (r.atribuicoes || [])) {
    const atual = String(a.asin || '');
    if (!atual.startsWith('http')) continue;
    const novo = mapa[atual];
    if (!novo) { semMapa++; continue; }
    if (!simular) { a.asinAntigo = atual; a.asin = novo; }
    reparadas++;
  }
  if (reparadas && !simular) {
    salvarRastreio();
    console.log('[RASTREIO] Reparo — ' + reparadas + ' atribuicao(oes) com asin de URL corrigida(s).');
  }
  return { reparadas, semMapa };
}

/** URLs curtas ainda presentes no campo asin do ledger, para montar o mapa. */
export function urlsNoAsinDeAtribuicoes() {
  const out = new Set();
  for (const a of (rastreio().atribuicoes || [])) {
    const v = String(a.asin || '');
    if (v.startsWith('http')) out.add(v);
  }
  return [...out];
}

export function listarAtribuicoes(desde = null) {
  const todas = rastreio().atribuicoes || [];
  if (!desde) return todas;
  return todas.filter(a => a.data >= desde);
}

carregarRastreio();

// ── LISTAS DE REENVIO ───────────────────────────────────────────────────────
// Conjunto nomeado de produtos da vitrine que o operador dispara de tempos em
// tempos (produtos que ele sabe que vendem). O disparo NAO e uma rajada: sai um
// produto por vez, com o intervalo que a lista define, para nao inundar o grupo.

export function carregarListas() {
  try { if (existsSync(cT('listas.json'))) E().listas = JSON.parse(readFileSync(cT('listas.json'), 'utf-8')); }
  catch (e) { console.log('[LISTAS] Erro ao carregar:', e.message); E().listas = {}; }
  return E().listas;
}
function salvarListas() {
  try { writeFileSync(cT('listas.json'), JSON.stringify(E().listas, null, 2), 'utf-8');
    agendarPush(pT('listas.json')); }
  catch (e) { console.log('[LISTAS] Erro ao salvar:', e.message); }
}

export function listarListas() {
  return Object.values(E().listas).sort((a, b) => (a.nome || '').localeCompare(b.nome || '', 'pt-BR'));
}
export function listaPorId(id) { return E().listas[id] || null; }

export function salvarLista(dados = {}) {
  const id = dados.id || ('L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
  const ant = E().listas[id] || {};

  const produtos = Array.isArray(dados.produtos)
    ? [...new Set(dados.produtos.filter(Boolean))]
    : (ant.produtos || []);

  // Intervalo minimo de 1 min: abaixo disso o disparo vira rajada, que e
  // exatamente o padrao que faz o WhatsApp marcar a conta como automacao.
  const intervalo = dados.intervaloMin !== undefined
    ? Math.min(Math.max(Number(dados.intervaloMin) || 1, 1), 720)
    : (ant.intervaloMin || 20);

  const modo = ['auto', 'fixo', 'nenhum'].includes(dados.cupomModo)
    ? dados.cupomModo : (ant.cupomModo || 'auto');

  // Cupom POR PRODUTO dentro da lista ({ asin: 'CODIGO' }). Vale por cima do
  // modo da lista so para aquele item: numa lista 'sem cupom', o unico produto
  // que tem cupom sai com ele e os demais seguem sem. Item que saiu da lista
  // leva o cupom junto.
  const _noLista = new Set(produtos.map(String));
  const _cupItemBruto = (dados.cuponsItem !== undefined ? dados.cuponsItem : ant.cuponsItem) || {};
  const cuponsItem = {};
  if (_cupItemBruto && typeof _cupItemBruto === 'object' && !Array.isArray(_cupItemBruto)) {
    for (const [a, cod] of Object.entries(_cupItemBruto)) {
      const k = String(a), v = String(cod || '').trim().toUpperCase();
      if (v && _noLista.has(k)) cuponsItem[k] = v;
    }
  }

  // Texto/nome editado por produto (envio unico pela extensao):
  // { asin: { texto, nome, nomeOriginal, precoFinal, cupom } }.
  const _edBruto = (dados.edicoesItem !== undefined ? dados.edicoesItem : ant.edicoesItem) || {};
  const edicoesItem = {};
  if (_edBruto && typeof _edBruto === 'object' && !Array.isArray(_edBruto)) {
    for (const [a, ed] of Object.entries(_edBruto)) {
      if (!_noLista.has(String(a)) || !ed || typeof ed !== 'object') continue;
      const e = {
        texto: String(ed.texto || '').slice(0, 4000),
        nome: String(ed.nome || '').trim().slice(0, 300),
        nomeOriginal: String(ed.nomeOriginal || '').trim().slice(0, 300),
        precoFinal: Number.isFinite(Number(ed.precoFinal)) ? Number(ed.precoFinal) : null,
        cupom: ed.cupom ? String(ed.cupom).trim().toUpperCase() : null,
      };
      if (e.texto || e.nome) edicoesItem[String(a)] = e;
    }
  }

  // Campos da oferta digitados na extensao (gatilho, nome, De, Por, cupom a mao,
  // IMPORTANTE): { asin: ajustes } — aplicados na montagem da hora do envio.
  const _ajBruto = (dados.ajustesItem !== undefined ? dados.ajustesItem : ant.ajustesItem) || {};
  const ajustesItem = {};
  if (_ajBruto && typeof _ajBruto === 'object' && !Array.isArray(_ajBruto)) {
    for (const [a, aj] of Object.entries(_ajBruto)) {
      if (!_noLista.has(String(a))) continue;
      const n = normalizarAjustesOferta(aj);
      if (n) ajustesItem[String(a)] = n;
    }
  }

  // ── ROTEAMENTO DA LISTA ──
  // O nicho curado da base de produtos so era lido pelo monitor de precos. A
  // lista montava a oferta SEM categoria, e oferta sem categoria cai nas
  // trilhas GERAIS: o grupo do nicho nunca recebia nada vindo de disparo
  // manual. Aqui a lista escolhe o que fazer com a curadoria do item.
  //   geral          ignora o nicho — comportamento historico, e o padrao
  //   nicho_e_geral  usa o nicho curado e tambem sai nas trilhas gerais
  //   so_nicho       sai apenas nos grupos da trilha daquele nicho
  const roteamento = ['geral', 'nicho_e_geral', 'so_nicho'].includes(dados.roteamento)
    ? dados.roteamento : (ant.roteamento || 'geral');

  // Envio unico: a lista existe apenas para carregar a fila deste disparo e some
  // sozinha quando a fila termina. Nao aceita agendamento — nao ha o que
  // reagendar numa lista que nao vai existir amanha.
  const efemera = dados.efemera !== undefined ? !!dados.efemera : !!ant.efemera;

  // PRIORIDADE MAXIMA: os itens furam a fila do portao de publicacao, seguram o
  // resto enquanto a lista anda e a cadencia conta do inicio de cada item
  // (ver comPortaoDePublicacao no server.js).
  const prioridade = dados.prioridade !== undefined ? !!dados.prioridade : !!ant.prioridade;

  // SELECAO DO DIA: a cada execucao o servidor reavalia os produtos e manda so
  // os mais atrativos do momento (ver selecionarProdutosDoDia no server.js). A
  // lista guarda todos; a fila do dia e que muda.
  const _sdBruto = dados.selecaoDia !== undefined ? (dados.selecaoDia || {}) : (ant.selecaoDia || {});
  const selecaoDia = (!efemera && _sdBruto.ativo) ? {
    ativo: true,
    maxItens: Math.min(Math.max(Math.round(Number(_sdBruto.maxItens) || 10), 1), 200),
    descontoMin: Number.isFinite(Number(_sdBruto.descontoMin)) && Number(_sdBruto.descontoMin) > 0
      ? Math.min(Number(_sdBruto.descontoMin), 90) : 0,
    excluirPiores: _sdBruto.excluirPiores !== false,
  } : null;

  // Janelas de envio no fuso de SP: [{inicio:'08:00', fim:'20:00'}]. Nulo/vazio
  // = usa o padrao do servidor (LISTA_JANELAS). Fora delas o worker adia o item
  // em vez de consumir a fila fora de hora.
  const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
  const janelasBrutas = dados.janelas !== undefined
    ? (Array.isArray(dados.janelas) ? dados.janelas : [])
    : (Array.isArray(ant.janelas) ? ant.janelas : []);
  const janelas = janelasBrutas
    .map(j => ({ inicio: String(j?.inicio || ''), fim: String(j?.fim || '') }))
    .filter(j => HHMM.test(j.inicio) && HHMM.test(j.fim));

  const ag = dados.agenda !== undefined ? (dados.agenda || {}) : (ant.agenda || {});
  const agenda = {
    ativo: !efemera && !!ag.ativo,
    diasSemana: Array.isArray(ag.diasSemana)
      ? ag.diasSemana.map(Number).filter(d => d >= 0 && d <= 6) : [],
    hora: /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(ag.hora || '')) ? ag.hora : '09:00',
  };

  E().listas[id] = {
    id,
    nome: dados.nome !== undefined ? String(dados.nome).trim() : (ant.nome || 'Lista sem nome'),
    produtos,
    efemera,
    intervaloMin: intervalo,
    cupomModo: modo,
    cupomCodigo: modo === 'fixo'
      ? String(dados.cupomCodigo || ant.cupomCodigo || '').trim().toUpperCase() : null,
    cuponsItem: Object.keys(cuponsItem).length ? cuponsItem : null,
    edicoesItem: Object.keys(edicoesItem).length ? edicoesItem : null,
    ajustesItem: Object.keys(ajustesItem).length ? ajustesItem : null,
    roteamento,
    prioridade,
    agenda,
    selecaoDia,
    janelas: janelas.length ? janelas : null,
    ativo: dados.ativo !== undefined ? !!dados.ativo : (ant.ativo !== false),
    execucao: ant.execucao || null,
    ultimoDisparo: ant.ultimoDisparo || null,
    criadoEm: ant.criadoEm || new Date().toISOString(),
    atualizadoEm: new Date().toISOString(),
  };
  salvarListas();
  return E().listas[id];
}

export function removerLista(id) {
  if (!E().listas[id]) return false;
  delete E().listas[id];
  salvarListas();
  return true;
}

/** Grava o andamento do disparo. Persistido para sobreviver a restart do container. */
export function atualizarExecucaoLista(id, execucao) {
  if (!E().listas[id]) return null;
  E().listas[id].execucao = execucao;
  if (execucao === null) E().listas[id].ultimoDisparo = new Date().toISOString();
  salvarListas();
  return E().listas[id];
}

/** Codigo de cupom a passar para o montador, conforme o modo da lista. */
export function cupomDaLista(lista, asin) {
  if (!lista) return null;
  // Cupom escolhido para ESTE produto na montagem vence o modo da lista.
  const doItem = asin != null ? lista.cuponsItem?.[String(asin)] : null;
  // '__SEM__' = operador pediu este item sem cupom nenhum, qualquer que seja o modo.
  if (doItem === '__SEM__') return 'nenhum';
  if (doItem) return doItem;
  // 'nenhum' precisa ser um sinal, nao ausencia de sinal: ausencia deixava o
  // montador cair no cupom vinculado ao item — o oposto do pedido.
  if (lista.cupomModo === 'nenhum') return 'nenhum';
  if (lista.cupomModo === 'fixo') return lista.cupomCodigo || null;
  return 'auto';
}

carregarListas();

_moduloPronto = true;

/**
 * Casa o cupom que a PAGINA DO PRODUTO anuncia com um registro da base.
 *
 * A pagina do ML entrega o beneficio (25%, R$ 16,50 de economia) e um
 * campaign_id, mas nunca o codigo digitavel — e o codigo e justamente a unica
 * coisa que o membro precisa. Dai a inversao de papeis: quanto vale vem do ML,
 * qual e o codigo vem daqui.
 *
 * Duas vias, nesta ordem:
 *   1. idCampanhaLoja — exato, sem ambiguidade possivel
 *   2. (tipo, valor) — funciona sempre, mas empata quando ha dois cupons de
 *      mesmo percentual. No empate NAO escolhe: devolve os candidatos para a
 *      mensagem citar "CUPOM1 ou CUPOM2" e o membro testar.
 *
 * Quando a via 2 acerta em cheio (candidato unico), grava o idCampanhaLoja no
 * registro. Da proxima vez o casamento ja sai pela via 1. Em caso de empate
 * nao aprende nada — gravar o id no cupom errado envenenaria a base.
 */
function cupomDivergeDaPagina(reg, pag) {
  const tetoPag = Number(pag.teto) || 0, tetoReg = Number(reg.limite) || 0;
  if (tetoPag && tetoReg && Math.abs(tetoPag - tetoReg) > 0.5) return true;
  const minPag = Number(pag.minimo) || 0, minReg = Number(reg.minimo) || 0;
  if (minPag && minReg && Math.abs(minPag - minReg) > 0.5) return true;
  return false;
}

export function casarCupomDaPagina(loja, cupomPagina) {
  const vazio = { reg: null, candidatos: [], via: null, ambiguo: false };
  if (!cupomPagina || !cupomPagina.valor) return vazio;
  const alvo = normalizarTexto(loja);

  const porCampanha = [], porValor = [];
  for (const reg of Object.values(E().cupons)) {
    if (!cupomVigente(reg)) continue;
    if (normalizarTexto(reg.loja) !== alvo) continue;

    let mesmaCampanha = !!(cupomPagina.idCampanhaLoja && reg.idCampanhaLoja &&
      String(reg.idCampanhaLoja) === String(cupomPagina.idCampanhaLoja));
    // Teto ou minimo diferentes do que o anuncio declara = outro cupom, mesmo
    // com o mesmo percentual (06/11/2026). OFICIAIS0511 (15%, minimo R$ 89,
    // limite R$ 40) casou sozinho por valor com o cupom "favorito" de 15%,
    // minimo R$ 149 e limite R$ 200 de um anuncio, aprendeu a campanha dele, e
    // o alerta de preco e a montagem passaram a usar o limite de R$ 40.
    if (cupomDivergeDaPagina(reg, cupomPagina)) {
      if (mesmaCampanha) {
        console.warn('[CUPONS] ' + reg.codigo + ': campanha ' + reg.idCampanhaLoja + ' desfeita (teto/minimo do anuncio nao batem com o cadastro).');
        reg.idCampanhaLoja = null; reg.atualizadoEm = new Date().toISOString(); salvarCuponsBase();
      }
      continue;
    }
    if (mesmaCampanha) porCampanha.push(reg);

    // Campanha divergente e PROVA de que nao e o mesmo cupom: o registro ja
    // sabe de qual campanha veio e o anuncio cita outra. Antes o casamento por
    // (tipo, valor) ignorava isso e um cupom de LOJA do vendedor (campanha
    // 13504679, sem codigo digitavel) virou "CUPOM BRINCADEIRAS" na mensagem
    // so porque os dois eram de 15% — o desconto estava certo, o codigo nao
    // existia para aquele produto. Registro ainda sem idCampanhaLoja continua
    // elegivel: e exatamente assim que a via 2 aprende o vinculo.
    const campanhaDivergente = !!(cupomPagina.idCampanhaLoja && reg.idCampanhaLoja) && !mesmaCampanha;
    if (campanhaDivergente) continue;

    // Cupom restrito NAO entra no casamento por (tipo, valor). Bater percentual
    // nao e prova de que ele vale para este produto — e restrito e exatamente o
    // cupom que so vale numa selecao fechada de itens. Sem esta guarda, um cupom
    // que nos criamos para tres produtos especificos era anunciado em qualquer
    // anuncio do ML que exibisse o mesmo percentual, e o codigo nao funcionava
    // no checkout. Pela via 1 (idCampanhaLoja) ele continua entrando: ali quem
    // declara a campanha e a pagina do proprio produto, o que e prova.
    if (cupomRestrito(reg)) continue;

    if (reg.tipo === cupomPagina.tipo && Number(reg.valor) === Number(cupomPagina.valor)) porValor.push(reg);
  }

  if (porCampanha.length === 1) {
    return { reg: porCampanha[0], candidatos: porCampanha, via: 'campanha', ambiguo: false };
  }
  if (porValor.length === 1) {
    const reg = porValor[0];
    if (cupomPagina.idCampanhaLoja && !reg.idCampanhaLoja) {
      reg.idCampanhaLoja = String(cupomPagina.idCampanhaLoja);
      reg.atualizadoEm = new Date().toISOString();
      salvarCuponsBase();
      console.log('[CUPONS] idCampanhaLoja ' + reg.idCampanhaLoja + ' aprendido para ' + reg.loja + ' ' + reg.codigo);
    }
    return { reg, candidatos: porValor, via: 'valor', ambiguo: false };
  }
  if (porValor.length > 1) {
    // Desempate pelo que a propria pagina declara (06/11/2026). Dois cupons de
    // mesmo percentual quase nunca tem o mesmo teto: a pagina traz o cap do
    // desconto (teto) e o preco sobre o qual ele vale. Caso real: MODASEMPRE
    // (12%, minimo R$ 79, teto R$ 60) e FAVORITO (12%, minimo R$ 149, teto
    // R$ 200) vigentes juntos — o casamento empatava e a conferencia dava
    // "cupom fora da base" com o codigo certo na base. Cada filtro so e
    // aplicado se deixar alguem; sem resposta unica, segue ambiguo como antes.
    let restantes = porValor;
    const teto = Number(cupomPagina.teto) || 0;
    if (teto) {
      const f = restantes.filter(r => Number(r.limite) === teto);
      if (f.length) restantes = f;
    }
    // Minimo acima do preco e eliminatorio (19/11/2026): antes o filtro so
    // valia "se deixasse alguem", e quando todos exigiam R$ 199 num item de
    // R$ 53 os dois codigos (OFFSEMPREML ou ELETROTECHML) iam para a mensagem.
    const preco = Number(cupomPagina.precoBase || cupomPagina.precoRef) || 0;
    if (preco) restantes = restantes.filter(r => !(Number(r.minimo) > preco));
    if (!restantes.length) return { reg: null, candidatos: [], via: 'valor', ambiguo: false };
    // Desempate nao grava idCampanhaLoja: e evidencia boa, mas nao exata.
    if (restantes.length === 1) {
      return { reg: restantes[0], candidatos: restantes, via: 'valor+teto', ambiguo: false };
    }
    return { reg: null, candidatos: restantes, via: 'valor', ambiguo: true };
  }
  return vazio;
}
