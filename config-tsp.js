// ═══════════════════════════════════════════════════════════════════════════
// config-tsp.js — configuracao da operacao TSP editavel pelo painel.
//
// Tudo que antes era hardcode de UMA operacao (links de afiliado, rodapes das
// mensagens, grupos especiais, blacklist do Telegram, nome da marca) mora aqui.
// E o alicerce do modelo hospedado: cada operador configura a propria operacao
// em tela, sem tocar em codigo nem em variavel de ambiente.
//
// Segue o mesmo padrao dos demais modulos de dados (radar_config, templates):
// leitura sincrona de ./sessao, gravacao local + agendarPush para o repositorio
// de dados. O arquivo config_tsp.json e versionado e sobrevive a perda do
// volume do Railway.
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { agendarPush } from './sync-github.js';
import { tenantContexto } from './tenants.js';

const SESSAO_DIR = './sessao';
// Mesmo valor de TENANT_PADRAO em tenants.js (nao importado para este modulo
// nao depender do registro). Raiz de ./sessao = operacao original, layout
// historico; demais operadores em ./sessao/tenants/<id>/.
const TENANT_RAIZ = 'tsp';
const RE_TENANT = /^[a-z0-9][a-z0-9-]{1,30}$/;

function caminhoLocalDe(tenantId) {
  return tenantId === TENANT_RAIZ
    ? SESSAO_DIR + '/config_tsp.json'
    : SESSAO_DIR + '/tenants/' + tenantId + '/config_tsp.json';
}
function caminhoPushDe(tenantId) {
  return tenantId === TENANT_RAIZ ? 'config_tsp.json' : 'tenants/' + tenantId + '/config_tsp.json';
}

// Valores padrao = operacao original (Tica Promos / Davi), que e o
// "primeiro usuario" do modelo hospedado. Um deploy novo sem config gravada se
// comporta exatamente como o sistema se comportava antes desta camada existir.
const CFG_TSP_PADRAO = {
  branding: {
    nome: 'Tica Promos',
  },
  // Links de afiliado usados no formatador de cupons (auto-envio e fila) e no
  // gerador manual do painel. Chave vazia = loja sem link: o cupom sai sem o
  // bloco "RESGATE O CUPOM AQUI" e a loja fica inelegivel para auto-envio.
  afiliados: {
    amazon:       'https://link.amazon/B0aA3uVrC',
    mercadolivre: 'https://meli.la/2xystLt',
    shopee_sem:   'https://s.shopee.com.br/9fHPmP3QZF',   // pagina de cupons (sem codigo)
    shopee_com:   'https://s.shopee.com.br/30kdYeLY0W',   // oferta com codigo
    magalu:       'https://magazineluiza.onelink.me/589508454/3jdc7bbv',
    zedelivery:   'https://ze.onelink.me/qZhP/p8z09c1x',
    // TAG AMAZON POR NICHO DO GRUPO DE DESTINO (16/12/2026).
    //
    // IDs de rastreamento da PROPRIA conta, criados em 16/12/2026 para medir a
    // comissao por nicho: a venda continua na mesma conta, so o ID muda. Terceira
    // opcao de tagAmazonDoGrupo, depois do mapa por JID e da regra por nome. O
    // nicho do grupo vem do resolvedor registrado pelo server (so grupo do TSP).
    // Chaves fixas: geral | bebidas | ferramentas | babykids | cafe | cupons
    // (grupo so-cupons). String vazia desliga aquele nicho; chave ausente ou tag
    // invalida volta a este padrao.
    // Desligar tudo sem deploy: env AMAZON_TAG_NICHO=0.
    tagsPorNicho: {
      // IDs confirmados pelo dono em 16/12/2026
      geral:       'geraltc-20',
      bebidas:     'bebidastc-20',
      ferramentas: 'ferramentastc-20',
      babykids:    'babykidstc-20',
      cupons:      'socuponstc-20',
      cafe:        'cafetc-20',   // confirmado pelo dono em 18/12/2026
    },
    // LINK CURTO DE RESGATE DE CUPOM POR NICHO DO GRUPO (16/12/2026).
    //
    // Os links de `afiliados` acima sao ENCURTADOS: a tag mora do outro lado do
    // redirect e a troca de tag nao os alcanca. O dono criou um link curto de
    // resgate de cupom da Amazon para cada ID de tagsPorNicho; no envio, o link
    // global e trocado literalmente pelo do nicho do grupo (trocasDeLinkDoGrupo).
    // Opcao de MENOR prioridade: regra por nome e linksPorGrupo vencem, loja a
    // loja. Mesmas chaves de tagsPorNicho; lojas = as de `afiliados`; so https.
    // Objeto vazio desliga aquele nicho; chave ausente ou sem link valido volta
    // a este padrao. So operacao padrao; AMAZON_TAG_NICHO=0 desliga tambem.
    // cafe (18/12/2026) nao tem link curto de resgate: fica de fora e o grupo
    // cafe segue com o link global (linksDoNicho devolve {}, sem troca).
    linksPorNicho: {
      // Links confirmados pelo dono em 16/12/2026
      geral:       { amazon: 'https://link.amazon/B06o4Bpdf' },
      bebidas:     { amazon: 'https://link.amazon/B013ISoOr' },
      ferramentas: { amazon: 'https://link.amazon/B09evQYbD' },
      babykids:    { amazon: 'https://link.amazon/B07Kzxj2w' },
      cupons:      { amazon: 'https://link.amazon/B09q3TSIy' },
    },
  },
  // TAG DE AFILIADO AMAZON POR GRUPO DE DESTINO.
  //
  // Excecao ao rastreio padrao: o link sai da API com a tag da conta e o pool
  // rotativo a substitui por um identificador de produto. Para os JIDs listados
  // aqui, a tag e trocada mais uma vez no momento do envio — depois de saber
  // para qual grupo a mensagem vai — para direcionar a comissao daquele grupo a
  // outra conta de associado.
  //
  //   { '<jid>@g.us': 'tag-20' }
  //
  // Grupo fora do mapa nao muda em NADA: continua com a tag do pool e continua
  // medido pelo desempenho. So vale para Amazon; Shopee, Mercado Livre, Magalu
  // e Awin saem intactos.
  //
  // Consequencia deliberada: a venda cai na conta do associado dono da tag, e
  // por isso NAO aparece no relatorio de comissoes nem no EPC desta operacao.
  // Vazio: destino unico. Toda a operacao aponta para a tag da conta propria
  // (davileles-20). A camada continua existindo para excecao futura, mas hoje
  // nenhum grupo desvia comissao.
  tagsPorGrupo: {},
  // LINK DE AFILIADO POR GRUPO DE DESTINO.
  //
  // Irmao de tagsPorGrupo, para o caso que a troca de tag nao resolve: os links
  // de resgate de cupom acima sao ENCURTADOS, e num link curto a tag mora do
  // outro lado do redirect — reescrever a query string nao muda nada. Entao,
  // para esses grupos, o link inteiro e substituido pelo do outro associado.
  //
  //   { '<jid>@g.us': { amazon: 'https://...' } }
  //
  // As chaves de loja sao as mesmas de `afiliados` (amazon, mercadolivre,
  // shopee_sem, shopee_com, magalu, zedelivery). Loja ausente no override
  // continua com o link global.
  // Vazio: destino unico (ver tagsPorGrupo).
  linksPorGrupo: {},
  // TROCAS LITERAIS DE LINK POR GRUPO — de -> para.
  //
  // Existe para os links de afiliado que NAO moram em `afiliados`: o convite do
  // Prime, por exemplo, e escrito direto no corpo do template da Amazon
  // (dados/tsp/templates.json), que e um so para todos os grupos. Trocar la
  // mudaria a conta em toda a operacao; aqui a troca vale so no destino.
  //
  //   { '<jid>@g.us': { 'https://link-antigo': 'https://link-novo' } }
  //
  // A troca e literal, comparando a string inteira: link que nao aparecer na
  // mensagem simplesmente nao casa e nada acontece.
  linksLiteraisPorGrupo: {},
  // REGRAS POR PREFIXO DO NOME DO GRUPO.
  //
  // Os mapas acima sao por JID, e JID novo so passa a valer depois que alguem
  // lembra de cadastra-lo. Uma familia de grupos que cresce ("Promos #01",
  // "#02", ...) precisaria da regra escrita uma vez: grupo criado amanha ja
  // nasce com a atribuicao certa, sem editar config.
  //
  // O prefixo e comparado no inicio do nome, sem acento e sem diferenciar
  // maiusculas. Primeira regra que casa vence. Um mapa por JID tem prioridade
  // sobre a regra de nome — a excecao pontual continua podendo existir.
  // Vazio: destino unico (ver tagsPorGrupo).
  regrasPorNome: [],
  // Rodapes anexados as mensagens. Texto livre — o operador pode usar crase
  // para o estilo monoespacado do WhatsApp, ou deixar vazio para nao anexar.
  rodapes: {
    // Mensagens de CUPOM (formatador automatico + gerador manual de cupom).
    cupom:       '`Convide seus amigos para entrar aqui no grupo: https://chat.whatsapp.com/HK7NL13BdPXKJPAGtvTKKg`',
    // Mensagens de OFERTA (gerador manual, mensagem livre e semente do
    // template padrao de produto).
    oferta:      '`Convide seus amigos para entrar aqui no grupo:  https://chat.whatsapp.com/Ia5ZTqeTJdXHG5OT9LUwz8`',
    // RODAPES EXTRA POR NICHO (convite cruzado). Cada regra e um bloco de texto
    // anexado ao FINAL da mensagem no momento do envio, grupo a grupo. Nada
    // aqui altera template salvo: sem regra que case, a mensagem sai exatamente
    // como saia antes desta camada existir.
    //   { id, nome, ativo, tipos:['oferta'|'cupom'|'manual'],
    //     categorias:[ids da taxonomia], escopo, texto }
    // escopo: 'fora-da-trilha' (padrao) anexa so nos grupos que NAO sao destino
    // de uma trilha da mesma categoria — e o que evita convidar para o grupo de
    // bebidas quem ja esta nele; 'todos' anexa em todo destino; 'so-trilha'
    // anexa apenas dentro do grupo de nicho; 'grupo-do-nicho' anexa em todo
    // envio a um grupo que e destino de uma trilha de uma das `categorias` da
    // regra, SEJA QUAL FOR a categoria do produto (nao exige categoria
    // confirmada — ex.: grupo cafe recebe produto que o classificador poe em
    // bebidas). Regra 'grupo-do-nicho' com `categorias` vazia nunca casa (nao
    // pega todo grupo de nicho).
    // Primeira regra que casa vence: duas regras aplicaveis nao viram dois
    // blocos empilhados no fim da mensagem.
    regras: [],
  },
  // Grupos especiais da operacao (JIDs de WhatsApp).
  //
  // Nao ha mais "grupo padrao": o destino de tudo que e oferta sao os grupos
  // marcados como DESTINO na aba Grupos. Um fallback escondido aqui fazia
  // oferta cair num grupo que o operador nao escolheu.
  grupos: {
    // Grupos que recebem SO cupom — nunca oferta de produto. Podem ser varios.
    cupons:   ['120363410183381243@g.us'],
    // Avisos operacionais (falhas, resumos) — nunca clientes.
    operador: '120363409136599326@g.us',
  },
  // Credenciais dos servicos. Ficam aqui para o operador configurar em tela, em
  // vez de depender de variavel de ambiente e redeploy. Vazio = usa a env de
  // mesmo nome, que continua valendo como fallback.
  //
  // ATENCAO: gravadas no repositorio de dados junto com o resto da config. Esse
  // repositorio PRECISA ser privado.
  credenciais: {
    AWIN_TOKEN: '', AWIN_PUBLISHER_ID: '', AWIN_FEED_APIKEY: '',
    SHOPEE_APP_ID: '', SHOPEE_SECRET: '',
    ML_CLIENT_ID: '', ML_CLIENT_SECRET: '', ML_AFF_TOKEN: '', ML_TAG: '',
    AMZ_CLIENT_ID: '', AMZ_CLIENT_SECRET: '', AMZ_PARTNER_TAG: '',
    MAGALU_LOJA: '',
    ANTHROPIC_API_KEY: '',
    TG_API_ID: '', TG_API_HASH: '',
    GITHUB_TOKEN: '', GITHUB_REPO_DADOS: '',
  },
  telegram: {
    // Substrings de titulo/username ou channelIds numericos a ignorar na
    // captura. Complementa (nao substitui) a env TG_CANAIS_IGNORADOS.
    canaisIgnorados: ['bugmundodasmilhas'],
  },
  // Conta que LE os grupos-fonte do radar. Vazio = conta principal, que era o
  // unico socket com handler de mensagens ate esta versao.
  //
  // Existe para o TSP e o CDV poderem ser lidos por NUMEROS DIFERENTES, cada um
  // no seu conjunto de grupos. Enquanto as duas operacoes apontarem para a
  // mesma conta, o comportamento e identico ao anterior: um socket le tudo.
  //
  // Conta caida devolve a leitura para a principal — ver contaLeitoraDe() no
  // server.js. Grupo cego e pior do que grupo lido pelo numero errado.
  leitura: {
    conta: '',
  },
  // Modo de disparo automatico. Decisao de OPERACAO, nao de infraestrutura:
  // mora aqui para o operador mudar em tela, sem mexer no Railway e sem
  // redeploy. String vazia = herda a env de mesmo nome (AUTO_ENVIO_CUPOM /
  // AUTO_ENVIO_OFERTA), que continua valendo como fallback — assim ninguem
  // perde a configuracao atual ao subir esta versao.
  autoEnvio: {
    // 'off' (tudo vai para a fila) | 'sombra' (avalia e loga, mas nao envia)
    // | 'on' (envia direto quando passa em todos os gates).
    cupom:  '',
    // Ofertas de marketplace nao tem modo 'sombra': 'off' | 'on'.
    oferta: '',
  },
};

// Config de partida por operador: a raiz herda os valores historicos da
// operacao original; um tenant novo nasce com tudo VAZIO — links, rodapes,
// grupos, credenciais. Evita o pior bug do modelo hospedado: comissao ou envio
// caindo na operacao errada por um campo esquecido.
function padraoDe(tenantId) {
  if (tenantId === TENANT_RAIZ) return CFG_TSP_PADRAO;
  const vazio = JSON.parse(JSON.stringify(CFG_TSP_PADRAO));
  for (const k of Object.keys(vazio.afiliados))   vazio.afiliados[k] = '';
  for (const k of Object.keys(vazio.rodapes)) {
    if (Array.isArray(vazio.rodapes[k])) vazio.rodapes[k] = [];
    else vazio.rodapes[k] = '';
  }
  for (const k of Object.keys(vazio.credenciais)) vazio.credenciais[k] = '';
  vazio.grupos = { cupons: [], operador: '' };
  vazio.telegram.canaisIgnorados = [];
  vazio.branding.nome = '';
  return vazio;
}

// Merge raso por secao: cada bloco do padrao e preenchido com o que veio do
// disco. Suficiente para a estrutura de 2 niveis deste arquivo e evita que uma
// config antiga (sem um campo novo) derrube o padrao do campo.
function estruturar(bruto, tenantId = TENANT_RAIZ) {
  const PADRAO = padraoDe(tenantId);
  const b = (bruto && typeof bruto === 'object') ? bruto : {};
  const out = {};
  for (const secao of Object.keys(PADRAO)) {
    out[secao] = { ...PADRAO[secao], ...(b[secao] && typeof b[secao] === 'object' ? b[secao] : {}) };
  }
  // Config gravada antes desta versao tem grupos.cupons como string e um
  // grupos.padrao que nao existe mais — normaliza sem perder o que estava la.
  const cup = out.grupos.cupons;
  out.grupos.cupons = (Array.isArray(cup) ? cup : [cup])
    .map(x => String(x || '').trim()).filter(Boolean);
  delete out.grupos.padrao;
  // Rodape de convite cruzado do grupo so-cupons: regra removida. Some do JSON
  // gravado para nao ressuscitar se alguem reler a config antiga.
  delete out.rodapes.grupoCupons;
  // Regras de rodape extra: normalizadas na leitura, nao na gravacao. Assim
  // config antiga (sem o campo) e config editada a mao no repositorio chegam
  // no mesmo formato para quem consome — regra torta vira regra descartada,
  // nunca excecao no meio de um envio.
  out.rodapes.regras = normalizarRegrasRodape(out.rodapes.regras);
  // Mapa jid -> tag: normalizado na leitura, como as regras de rodape. Entrada
  // torta (jid vazio, tag fora do formato da Amazon) e descartada em vez de
  // virar excecao no meio de um envio.
  out.afiliados.tagsPorGrupo = normalizarTagsPorGrupo(out.afiliados.tagsPorGrupo);
  out.afiliados.linksPorGrupo = normalizarLinksPorGrupo(out.afiliados.linksPorGrupo);
  out.afiliados.linksLiteraisPorGrupo = normalizarLiteraisPorGrupo(out.afiliados.linksLiteraisPorGrupo);
  out.afiliados.regrasPorNome = normalizarRegrasPorNome(out.afiliados.regrasPorNome);
  // Config gravada sem a chave (caso de producao em 16/12/2026) recebe o
  // padrao pelo merge acima; o normalizador completa chave a chave. Operador
  // novo (tenant != raiz) nasce sem tag por nicho.
  out.afiliados.tagsPorNicho = normalizarTagsPorNicho(out.afiliados.tagsPorNicho,
    tenantId === TENANT_RAIZ ? CFG_TSP_PADRAO.afiliados.tagsPorNicho : {});
  out.afiliados.linksPorNicho = normalizarLinksPorNicho(out.afiliados.linksPorNicho,
    tenantId === TENANT_RAIZ ? CFG_TSP_PADRAO.afiliados.linksPorNicho : {});
  // Credencial nao preenchida fica string vazia, nunca undefined: o painel
  // precisa distinguir "nao configurado" de "campo inexistente".
  for (const k of Object.keys(CFG_TSP_PADRAO.credenciais)) {
    out.credenciais[k] = String(out.credenciais[k] ?? '').trim();
  }
  // canaisIgnorados precisa ser array de strings limpas.
  out.telegram.canaisIgnorados = Array.isArray(out.telegram.canaisIgnorados)
    ? out.telegram.canaisIgnorados.map(s => String(s).trim().toLowerCase()).filter(Boolean)
    : padraoDe(tenantId).telegram.canaisIgnorados.slice();
  return out;
}

// Regra sem texto e regra que nao faz nada: sai da lista. Os demais campos tem
// default seguro — o escopo mais conservador ('fora-da-trilha') e o tipo mais
// comum ('oferta'), para que um cadastro incompleto nunca vire cupom com
// convite cruzado que ninguem pediu.
// A Amazon so aceita tag no formato <nome>-<numero> (ex.: davileles-20). Qualquer
// outra coisa viraria um link com tag invalida — a venda ate acontece, mas sem
// atribuicao para ninguem. Melhor descartar e deixar o grupo no fluxo normal.
const RE_TAG_AFILIADO = /^[a-z0-9](?:[a-z0-9._-]{1,48})-[0-9]{2}$/i;

function normalizarTagsPorGrupo(bruto) {
  const o = (bruto && typeof bruto === 'object' && !Array.isArray(bruto)) ? bruto : {};
  const out = {};
  for (const [jid, tag] of Object.entries(o)) {
    const j = String(jid || '').trim();
    const t = String(tag || '').trim();
    if (!j || !t) continue;
    if (!RE_TAG_AFILIADO.test(t)) {
      console.log('[CFG-TSP] Tag de afiliado ignorada (formato invalido): ' + j + ' -> ' + t);
      continue;
    }
    out[j] = t;
  }
  return out;
}

// Nichos aceitos em tagsPorNicho: os mesmos slugs do sub_id da Shopee
// (slugNichoDoGrupo no server). Chave desconhecida e descartada.
const NICHOS_TAG = ['geral', 'bebidas', 'ferramentas', 'babykids', 'cupons', 'cafe'];

// Para cada nicho: string vazia explicita = desligado (''); tag valida = ela;
// ausente, nao-string ou fora do formato da Amazon = padrao do operador.
function normalizarTagsPorNicho(bruto, padrao = {}) {
  const o = (bruto && typeof bruto === 'object' && !Array.isArray(bruto)) ? bruto : {};
  const out = {};
  for (const n of NICHOS_TAG) {
    const pad = String(padrao[n] || '');
    if (!Object.prototype.hasOwnProperty.call(o, n) || typeof o[n] !== 'string') { out[n] = pad; continue; }
    const t = o[n].trim();
    if (!t) { out[n] = ''; continue; }
    if (!RE_TAG_AFILIADO.test(t)) {
      console.log('[CFG-TSP] Tag por nicho ignorada (formato invalido): ' + n + ' -> ' + t);
      out[n] = pad;
      continue;
    }
    out[n] = t;
  }
  return out;
}

// Chaves de loja aceitas no override por grupo: exatamente as de `afiliados`.
// Uma chave desconhecida seria um override que nunca casa com nada, e um erro
// de digitacao passaria despercebido ate alguem conferir o relatorio.
const LOJAS_AFILIADO = ['amazon', 'mercadolivre', 'shopee_sem', 'shopee_com', 'magalu', 'zedelivery'];

// Para cada nicho: objeto vazio explicito = desligado ({}); objeto com ao menos
// um link valido (loja de LOJAS_AFILIADO, URL https) = esses links; ausente,
// nao-objeto ou sem nenhum link valido = padrao do operador.
function normalizarLinksPorNicho(bruto, padrao = {}) {
  const o = (bruto && typeof bruto === 'object' && !Array.isArray(bruto)) ? bruto : {};
  const out = {};
  for (const n of NICHOS_TAG) {
    const pad = (padrao[n] && typeof padrao[n] === 'object') ? { ...padrao[n] } : {};
    const m = Object.prototype.hasOwnProperty.call(o, n) ? o[n] : undefined;
    if (!m || typeof m !== 'object' || Array.isArray(m)) { out[n] = pad; continue; }
    if (!Object.keys(m).length) { out[n] = {}; continue; }
    const limpo = {};
    for (const [loja, url] of Object.entries(m)) {
      const l = String(loja || '').trim().toLowerCase();
      const u = String(url || '').trim();
      if (!l || !u) continue;
      if (!LOJAS_AFILIADO.includes(l) || !/^https:\/\//i.test(u)) {
        console.log('[CFG-TSP] Link por nicho ignorado (loja desconhecida ou nao e https): ' + n + ' -> ' + l);
        continue;
      }
      limpo[l] = u;
    }
    out[n] = Object.keys(limpo).length ? limpo : pad;
  }
  return out;
}

function normalizarLinksPorGrupo(bruto) {
  const o = (bruto && typeof bruto === 'object' && !Array.isArray(bruto)) ? bruto : {};
  const out = {};
  for (const [jid, mapa] of Object.entries(o)) {
    const j = String(jid || '').trim();
    if (!j || !mapa || typeof mapa !== 'object') continue;
    const limpo = {};
    for (const [loja, url] of Object.entries(mapa)) {
      const l = String(loja || '').trim().toLowerCase();
      const u = String(url || '').trim();
      if (!l || !u) continue;
      if (!LOJAS_AFILIADO.includes(l)) {
        console.log('[CFG-TSP] Override de link ignorado (loja desconhecida): ' + j + ' -> ' + l);
        continue;
      }
      if (!/^https?:\/\//i.test(u)) {
        console.log('[CFG-TSP] Override de link ignorado (nao e URL): ' + j + ' -> ' + l);
        continue;
      }
      limpo[l] = u;
    }
    if (Object.keys(limpo).length) out[j] = limpo;
  }
  return out;
}

/** Sem acento, sem espaco duplo, minusculo — para o prefixo casar como o olho ve. */
function chaveNome(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizarRegrasPorNome(bruto) {
  const lista = Array.isArray(bruto) ? bruto : [];
  const out = [];
  lista.forEach((b, i) => {
    const o = (b && typeof b === 'object') ? b : {};
    const prefixo = chaveNome(o.prefixo || o.nome);
    if (!prefixo) return;
    const tag = String(o.tag || '').trim();
    if (tag && !RE_TAG_AFILIADO.test(tag)) {
      console.log('[CFG-TSP] Regra por nome ignorada (tag invalida): ' + prefixo);
      return;
    }
    const links = {};
    for (const [loja, url] of Object.entries(o.links || {})) {
      const l = String(loja || '').trim().toLowerCase();
      const u = String(url || '').trim();
      if (l && u && LOJAS_AFILIADO.includes(l) && /^https?:\/\//i.test(u)) links[l] = u;
    }
    const literais = {};
    for (const [de, para] of Object.entries(o.literais || {})) {
      const d = String(de || '').trim(), a = String(para || '').trim();
      if (d && a && d !== a && /^https?:\/\//i.test(d) && /^https?:\/\//i.test(a)) literais[d] = a;
    }
    if (!tag && !Object.keys(links).length && !Object.keys(literais).length) return;
    out.push({ nome: String(o.nome || prefixo), prefixo, tag: tag || null, links, literais });
  });
  return out;
}

function normalizarLiteraisPorGrupo(bruto) {
  const o = (bruto && typeof bruto === 'object' && !Array.isArray(bruto)) ? bruto : {};
  const out = {};
  for (const [jid, mapa] of Object.entries(o)) {
    const j = String(jid || '').trim();
    if (!j || !mapa || typeof mapa !== 'object') continue;
    const limpo = {};
    for (const [de, para] of Object.entries(mapa)) {
      const d = String(de || '').trim();
      const a = String(para || '').trim();
      if (!d || !a || d === a) continue;
      if (!/^https?:\/\//i.test(d) || !/^https?:\/\//i.test(a)) {
        console.log('[CFG-TSP] Troca literal ignorada (nao e URL): ' + j + ' -> ' + d);
        continue;
      }
      limpo[d] = a;
    }
    if (Object.keys(limpo).length) out[j] = limpo;
  }
  return out;
}

const ESCOPOS_RODAPE = ['fora-da-trilha', 'todos', 'so-trilha', 'grupo-do-nicho'];
const TIPOS_RODAPE   = ['oferta', 'cupom', 'manual'];

function normalizarRegrasRodape(bruto) {
  const lista = Array.isArray(bruto) ? bruto : [];
  const vistos = new Set();
  const out = [];
  lista.forEach((b, i) => {
    const o = (b && typeof b === 'object') ? b : {};
    const texto = String(o.texto ?? '').trim();
    if (!texto) return;
    let id = String(o.id || '').trim() || ('rod' + (i + 1));
    while (vistos.has(id)) id += '-' + (i + 1);
    vistos.add(id);
    const tipos = [...new Set((Array.isArray(o.tipos) ? o.tipos : [])
      .map(x => String(x || '').trim().toLowerCase())
      .filter(t => TIPOS_RODAPE.includes(t)))];
    out.push({
      id,
      nome: String(o.nome || '').trim() || ('Rodape ' + (i + 1)),
      ativo: o.ativo !== false,
      tipos: tipos.length ? tipos : ['oferta'],
      categorias: [...new Set((Array.isArray(o.categorias) ? o.categorias : [])
        .map(x => String(x || '').trim()).filter(Boolean))],
      escopo: ESCOPOS_RODAPE.includes(String(o.escopo || '')) ? String(o.escopo) : 'fora-da-trilha',
      texto,
    });
  });
  return out;
}

const _cfgs = new Map();   // tenantId -> config estruturada

// Resolucao do operador: parametro explicito > contexto da requisicao
// (AsyncLocalStorage, aberto pelo middleware) > operacao padrao. Assim os
// acessores chamados sem parametro dentro de uma requisicao ja enxergam o
// tenant certo, e pipelines/workers sem contexto caem na raiz.
function resolver(tenantId) {
  const id = tenantId || tenantContexto() || TENANT_RAIZ;
  return RE_TENANT.test(String(id || '')) ? id : TENANT_RAIZ;
}

function obter(tenantId) {
  const id = resolver(tenantId);
  if (!_cfgs.has(id)) carregarUm(id);
  return _cfgs.get(id);
}

function carregarUm(tenantId) {
  const caminho = caminhoLocalDe(tenantId);
  try {
    if (existsSync(caminho)) {
      _cfgs.set(tenantId, estruturar(JSON.parse(readFileSync(caminho, 'utf-8')), tenantId));
    } else {
      _cfgs.set(tenantId, estruturar({}, tenantId));
    }
  } catch (e) {
    console.log('[CFG-TSP] Erro ao carregar config de "' + tenantId + '":', e.message);
    if (!_cfgs.has(tenantId)) _cfgs.set(tenantId, estruturar({}, tenantId));
  }
  if (tenantId === TENANT_RAIZ) aplicarCredenciais();
}

// Recarrega do disco: o padrao sempre, e todo tenant com pasta em ./sessao/tenants.
export function carregarConfigTsp() {
  _cfgs.clear();
  carregarUm(TENANT_RAIZ);
  try {
    const dir = SESSAO_DIR + '/tenants';
    if (existsSync(dir)) {
      for (const id of readdirSync(dir)) {
        if (RE_TENANT.test(id) && id !== TENANT_RAIZ) carregarUm(id);
      }
    }
  } catch (e) { console.log('[CFG-TSP] Erro ao enumerar tenants:', e.message); }
  console.log('[CFG-TSP] Config carregada para ' + _cfgs.size + ' operador(es).');
  return obter();
}

export function configTsp(tenantId) { return obter(tenantId); }

// Chaves de `afiliados` que NAO sao link de loja: mapas de atribuicao por
// grupo, com normalizacao propria em estruturar(). Ficam fora da validacao de
// URL da gravacao.
const CHAVES_ESTRUTURADAS_AFILIADOS = new Set([
  'tagsPorGrupo', 'linksPorGrupo', 'linksLiteraisPorGrupo', 'regrasPorNome',
  'tagsPorNicho', 'linksPorNicho',
]);

// Dois formatos de JID de grupo convivem no WhatsApp: o atual, so digitos
// (120363...@g.us), e o LEGADO de grupos criados ha anos, que carrega o numero
// de quem criou mais o timestamp da criacao (14077809110-1570099076@g.us).
// A regex antiga so aceitava o primeiro — e como entrada invalida e DESCARTADA
// em silencio no normalizador, cadastrar um grupo antigo pela tela devolvia
// 200 OK e o grupo sumia da lista no proximo carregamento. Foi exatamente o
// que aconteceu com o "Plantao Informativo das Milhas".
const RE_JID_GRUPO = /^\d{5,}(?:-\d{5,})?@g\.us$/;

export function salvarConfigTsp(parcial = {}, tenantId) {
  tenantId = resolver(tenantId);
  const atual = obter(tenantId);
  const novo = estruturar({
    branding: { ...atual.branding, ...(parcial.branding || {}) },
    afiliados:{ ...atual.afiliados, ...(parcial.afiliados || {}) },
    rodapes:  { ...atual.rodapes,   ...(parcial.rodapes   || {}) },
    grupos:   { ...atual.grupos,    ...(parcial.grupos    || {}) },
    telegram: { ...atual.telegram,  ...(parcial.telegram  || {}) },
    autoEnvio:{ ...atual.autoEnvio, ...(parcial.autoEnvio || {}) },
    leitura:  { ...atual.leitura,  ...(parcial.leitura  || {}) },
    credenciais: { ...atual.credenciais, ...(parcial.credenciais || {}) },
  }, tenantId);

  // Modo invalido aqui viraria disparo em massa por engano: recusa explicita.
  const MODOS_CUPOM  = ['', 'off', 'sombra', 'on'];
  const MODOS_OFERTA = ['', 'off', 'on'];
  novo.autoEnvio.cupom  = String(novo.autoEnvio.cupom  || '').trim().toLowerCase();
  novo.autoEnvio.oferta = String(novo.autoEnvio.oferta || '').trim().toLowerCase();
  if (!MODOS_CUPOM.includes(novo.autoEnvio.cupom)) {
    throw new Error('Auto-envio de cupom invalido: use off, sombra ou on.');
  }
  if (!MODOS_OFERTA.includes(novo.autoEnvio.oferta)) {
    throw new Error('Auto-envio de oferta invalido: use off ou on.');
  }
  // Apelido de conta fora do formato aceito por /contas/:id seria uma leitora
  // que nunca existe — e o grupo ficaria sendo lido pela principal para sempre,
  // sem ninguem entender por que a troca "nao pegou".
  novo.leitura.conta = String(novo.leitura.conta || '').trim();
  if (novo.leitura.conta && !/^[a-z0-9_-]{2,24}$/i.test(novo.leitura.conta)) {
    throw new Error('Conta de leitura invalida: use o apelido da conta (2 a 24 caracteres).');
  }
  // Um JID invalido quebra avisos do operador em silencio — melhor recusar.
  // Tenant novo pode ficar sem grupo do operador ate conectar o WhatsApp.
  const opd = String(novo.grupos.operador || '').trim();
  novo.grupos.operador = opd;
  if (opd && !RE_JID_GRUPO.test(opd)) {
    throw new Error('Grupo do operador invalido: informe um JID de grupo (…@g.us).');
  }
  if (!opd && tenantId === TENANT_RAIZ) {
    throw new Error('Grupo do operador e obrigatorio na operacao padrao.');
  }
  for (const jid of novo.grupos.cupons) {
    if (!RE_JID_GRUPO.test(jid)) {
      throw new Error('Grupo so-cupons invalido: "' + jid + '" nao e um JID de grupo (…@g.us).');
    }
  }
  // Links: se preenchidos, precisam ser http(s). Vazio e permitido (loja sem link).
  //
  // `afiliados` guarda DOIS tipos de coisa: os links por loja (strings) e os
  // mapas de atribuicao por grupo (objetos e array, normalizados em estruturar).
  // Validar tudo como URL transformava `tagsPorGrupo` em "[object Object]" e
  // derrubava qualquer gravacao vinda do painel — as chaves estruturadas ficam
  // de fora, que quem as valida sao os normalizadores.
  for (const [k, v] of Object.entries(novo.afiliados)) {
    if (CHAVES_ESTRUTURADAS_AFILIADOS.has(k)) continue;
    const s = String(v || '').trim();
    novo.afiliados[k] = s;
    if (s && !/^https?:\/\//i.test(s)) {
      throw new Error('Link de afiliado "' + k + '" invalido: use uma URL http(s) ou deixe vazio.');
    }
  }
  _cfgs.set(tenantId, novo);
  // Injecao em process.env e inerentemente global: so a operacao padrao usa
  // esse caminho. Credenciais dos demais operadores ficam armazenadas e passam
  // a ser consumidas por contexto na fase 2.3.
  if (tenantId === TENANT_RAIZ) aplicarCredenciais();
  try {
    const caminho = caminhoLocalDe(tenantId);
    const dir = caminho.slice(0, caminho.lastIndexOf('/'));
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(caminho, JSON.stringify(novo, null, 2), 'utf-8');
    agendarPush(caminhoPushDe(tenantId));
  } catch (e) { console.log('[CFG-TSP] Erro ao salvar config de "' + tenantId + '":', e.message); }
  return novo;
}

// ── Acessores usados pelo restante do servidor ───────────────────────────────

// Mapa no formato historico do LINKS_TSP, para o formatador nao mudar de shape.
export function linksTsp(tenantId) {
  const a = obter(tenantId).afiliados || {};
  return {
    'Amazon':         a.amazon || '',
    'Mercado Livre':  a.mercadolivre || '',
    'Shopee_sem':     a.shopee_sem || '',
    'Shopee_com':     a.shopee_com || '',
    'Magazine Luiza': a.magalu || '',
    'Zé Delivery':    a.zedelivery || '',
  };
}

export function rodapeCupom(tenantId)       { return (obter(tenantId).rodapes.cupom || '').trim(); }
export function rodapeOferta(tenantId)      { return (obter(tenantId).rodapes.oferta || '').trim(); }
/** Regras de rodape extra por nicho, ja normalizadas e na ordem de prioridade. */
export function rodapesRegras(tenantId) {
  const r = obter(tenantId).rodapes.regras;
  return Array.isArray(r) ? r.map(x => ({ ...x, tipos: x.tipos.slice(), categorias: x.categorias.slice() })) : [];
}

// O nome do grupo vive no cache do WhatsApp, dentro do server. Em vez de mudar a
// assinatura de tudo que consome estas funcoes, o server registra o resolvedor
// uma vez no boot. Sem resolvedor, as regras por nome simplesmente nao casam e o
// comportamento e o dos mapas por JID — nunca um erro no meio de um envio.
let _nomeDoGrupo = null;
export function registrarResolvedorDeNome(fn) {
  _nomeDoGrupo = (typeof fn === 'function') ? fn : null;
}
function nomeDe(jid) {
  if (!_nomeDoGrupo) return '';
  try { return String(_nomeDoGrupo(jid) || ''); } catch (e) { return ''; }
}

// Nicho do grupo (geral | bebidas | ferramentas | babykids | cafe | cupons), tambem injetado
// pelo server no boot. O resolvedor devolve null para grupo que nao e do TSP:
// grupo do CDV e conversa avulsa nunca recebem tag de nicho.
let _nichoDoGrupo = null;
export function registrarResolvedorDeNicho(fn) {
  _nichoDoGrupo = (typeof fn === 'function') ? fn : null;
}
function nichoDe(jid) {
  if (!_nichoDoGrupo) return null;
  try { return _nichoDoGrupo(jid) || null; } catch (e) { return null; }
}

/** Nicho do grupo para tag/link por nicho: so operacao padrao, null se desligado. */
function nichoAtivoDe(jid, tenantId) {
  if (String(process.env.AMAZON_TAG_NICHO ?? '').trim() === '0') return null;
  if (resolver(tenantId) !== TENANT_RAIZ) return null;
  return nichoDe(jid);
}

/** Tag do nicho do grupo (so operacao padrao), ou null. */
function tagDoNicho(jid, tenantId) {
  const nicho = nichoAtivoDe(jid, tenantId);
  if (!nicho) return null;
  const mapa = obter(tenantId).afiliados.tagsPorNicho || {};
  return Object.prototype.hasOwnProperty.call(mapa, nicho) ? (mapa[nicho] || null) : null;
}

/** Links do nicho do grupo ({ loja: url }), mesmas condicoes de tagDoNicho. */
function linksDoNicho(jid, tenantId) {
  const nicho = nichoAtivoDe(jid, tenantId);
  if (!nicho) return {};
  const mapa = obter(tenantId).afiliados.linksPorNicho || {};
  const m = Object.prototype.hasOwnProperty.call(mapa, nicho) ? mapa[nicho] : null;
  return (m && typeof m === 'object') ? m : {};
}

/** Primeira regra por nome que casa com o prefixo do grupo, ou null. */
function regraDoNome(jid, tenantId) {
  const nome = chaveNome(nomeDe(jid));
  if (!nome) return null;
  try {
    const regras = obter(tenantId).afiliados.regrasPorNome || [];
    return regras.find(r => nome.startsWith(r.prefixo)) || null;
  } catch (e) { return null; }
}

/**
 * Tag de afiliado Amazon do grupo, ou null.
 * Ordem: mapa por JID (excecao pontual) > regra por prefixo de nome >
 * tag do nicho do grupo (tagsPorNicho, so grupo do TSP na operacao padrao).
 */
export function tagAmazonDoGrupo(jid, tenantId) {
  const j = String(jid || '').trim();
  if (!j) return null;
  try {
    const porJid = obter(tenantId).afiliados.tagsPorGrupo[j];
    if (porJid) return porJid;
    const regra = regraDoNome(j, tenantId);
    if (regra?.tag) return regra.tag;
    return tagDoNicho(j, tenantId);
  } catch (e) { return null; }
}
/**
 * Pares [linkGlobal, linkDoGrupo] para substituir no texto ao enviar para `jid`.
 * Cruza o override com os links globais aqui, e nao em quem chama, porque a
 * substituicao so faz sentido contra o link que REALMENTE foi renderizado.
 * Prioridade por loja: mapa por JID > regra por nome > link do nicho do grupo
 * (linksPorNicho, so grupo do TSP na operacao padrao).
 * Grupo sem override, ou override igual ao global, devolve lista vazia.
 */
export function trocasDeLinkDoGrupo(jid, tenantId) {
  const j = String(jid || '').trim();
  if (!j) return [];
  try {
    const cfg = obter(tenantId);
    const regra = regraDoNome(j, tenantId);
    // Mapa por JID sobrescreve a regra por nome, chave a chave: a excecao
    // pontual continua valendo mesmo para um grupo que casa no prefixo.
    const over = {
      ...linksDoNicho(j, tenantId),
      ...(regra?.links || {}),
      ...(cfg.afiliados.linksPorGrupo[j] || {}),
    };
    const literais = { ...(regra?.literais || {}), ...(cfg.afiliados.linksLiteraisPorGrupo[j] || {}) };
    if (!Object.keys(over).length && !Object.keys(literais).length) return [];
    const globais = cfg.afiliados;
    const pares = [];
    for (const [loja, url] of Object.entries(over)) {
      const global = String(globais[loja] || '').trim();
      if (!global || global === url) continue;
      pares.push([global, url]);
    }
    // Trocas literais entram na mesma lista: para quem consome, e tudo
    // "substitua esta URL por aquela antes de enviar".
    for (const [de, para] of Object.entries(literais)) pares.push([de, para]);
    return pares;
  } catch (e) { return []; }
}

export function tagsAmazonPorGrupo(tenantId) {
  try { return { ...obter(tenantId).afiliados.tagsPorGrupo }; } catch (e) { return {}; }
}

/** Apelido da conta que LE os grupos-fonte do radar. Vazio -> principal. */
export function contaLeitoraTsp(tenantId) { return (obter(tenantId).leitura || {}).conta || ''; }

export function gruposTspCupons(tenantId)   { return (obter(tenantId).grupos.cupons || []).slice(); }
export function grupoOperadorTsp(tenantId)  { return obter(tenantId).grupos.operador; }

// ── CREDENCIAIS ──────────────────────────────────────────────────────────────
// Em vez de trocar cada leitura de process.env espalhada pelos modulos, o que
// esta gravado e ESCRITO em process.env no boot e a cada gravacao. Assim todo
// o codigo existente continua lendo do mesmo lugar e o painel passa a mandar,
// com a env do Railway sobrando como fallback de quem nao preencheu nada.
export function aplicarCredenciais() {
  const c = (_cfgs.get(TENANT_RAIZ) || {}).credenciais || {};
  const aplicadas = [];
  for (const [chave, valor] of Object.entries(c)) {
    const v = String(valor || '').trim();
    if (!v) continue;
    process.env[chave] = v;
    aplicadas.push(chave);
  }
  if (aplicadas.length) console.log('[CFG-TSP] ' + aplicadas.length + ' credencial(is) da config aplicada(s).');
  return aplicadas;
}

/**
 * Estado das credenciais para a tela. NUNCA devolve o valor: so se esta
 * preenchida, de onde veio e um sufixo para o operador reconhecer qual chave
 * esta la sem poder copia-la de volta.
 */
export function estadoCredenciais(tenantId) {
  tenantId = resolver(tenantId);
  const c = obter(tenantId).credenciais || {};
  const out = {};
  for (const chave of Object.keys(CFG_TSP_PADRAO.credenciais)) {
    const daConfig = String(c[chave] || '').trim();
    // A env do Railway e infraestrutura da OPERACAO PADRAO — operador novo nao
    // enxerga (nem herda) as chaves da plataforma.
    const daEnv    = tenantId === TENANT_RAIZ ? String(process.env[chave] || '').trim() : '';
    const valor    = daConfig || daEnv;
    out[chave] = {
      preenchida: !!valor,
      origem: daConfig ? 'painel' : (daEnv ? 'railway' : null),
      sufixo: valor ? '…' + valor.slice(-4) : null,
    };
  }
  return out;
}

export function tgIgnoradosConfig(tenantId) { return obter(tenantId).telegram.canaisIgnorados.slice(); }

// ── MODO DE AUTO-ENVIO ───────────────────────────────────────────────────────
// Ordem de resolucao: config do painel -> env do Railway -> padrao seguro.
// Lidos a CADA decisao de envio (nunca cacheados numa const de modulo), para
// que salvar no painel passe a valer na hora, sem restart.
export function modoAutoEnvioCupom(tenantId) {
  const cfg = String(obter(tenantId).autoEnvio?.cupom || '').trim().toLowerCase();
  if (cfg) return cfg;
  return String(process.env.AUTO_ENVIO_CUPOM || 'sombra').toLowerCase();
}

export function modoAutoEnvioOferta(tenantId) {
  const cfg = String(obter(tenantId).autoEnvio?.oferta || '').trim().toLowerCase();
  if (cfg) return cfg;
  return String(process.env.AUTO_ENVIO_OFERTA || 'off').toLowerCase();
}

// De onde veio cada modo — o painel precisa dizer se o valor esta vindo da
// tela ou ainda da env, senao o operador nao entende por que mudar no Railway
// deixou de ter efeito (ou por que ainda tem).
export function origemAutoEnvio(tenantId) {
  const a = obter(tenantId).autoEnvio || {};
  return {
    cupom:  String(a.cupom  || '').trim() ? 'painel' : 'env',
    oferta: String(a.oferta || '').trim() ? 'painel' : 'env',
  };
}

// ── Credencial por contexto (fase 2.3) ───────────────────────────────────────
// Resolucao para os radares: o que o operador do contexto salvou no painel; na
// operacao padrao a env do Railway continua valendo como fallback. Operador
// novo NUNCA herda credencial da plataforma — sem a chave dele, a integracao
// simplesmente fica indisponivel para ele.
export function credencialTsp(nome, tenantId) {
  const id = resolver(tenantId);
  const daConfig = String(((obter(id).credenciais || {})[nome]) || '').trim();
  if (daConfig) return daConfig;
  return id === TENANT_RAIZ ? String(process.env[nome] || '').trim() : '';
}

// Auto-carrega no import: os modulos que consomem (server.js, radar-amazon.js)
// podem ler a config imediatamente, sem depender da ordem do boot.
carregarConfigTsp();
// Aplica antes de qualquer outro modulo ler process.env. Modulos que guardam a
// credencial numa const no topo (Telegram, por exemplo) so pegam o valor novo
// no proximo restart — os demais leem a cada uso e mudam na hora.
aplicarCredenciais();
