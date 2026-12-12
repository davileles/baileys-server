// Mensagens recorrentes nos grupos CDV (12/12/2026, decisao do Davi).
//
// Cada serie sai uma vez por semana, no mesmo dia e horario, num grupo fixo,
// em rodizio de 4 textos: a semana 0 (a do `inicio`) usa mensagens[0], a
// seguinte mensagens[1], e assim por diante, voltando ao [0] na quinta semana.
// Horario sempre em -03:00 fixo (America/Sao_Paulo, sem horario de verao).
//
// Quem transforma isso em agendamento e o worker do server.js: ele pega a
// proxima ocorrencia de cada serie ativa e grava em agendamentos.json com o id
// deterministico `rec-<serie>-<AAAA-MM-DD>`. Para pular uma semana, basta
// cancelar esse agendamento no painel; o worker nao recria um id que ja existe.
//
// Este modulo e puro: nao le disco nem relogio por conta propria.

const OFFSET_SP = '-03:00';
const SEMANA_MS = 7 * 24 * 60 * 60 * 1000;
const DIA_MS = 24 * 60 * 60 * 1000;

export const SERIES_RECORRENTES = [
  {
    id: 'emissoes',
    grupo: 'cdv_emissao',
    diaSemana: 3, // quarta
    hora: '21:00',
    inicio: '2026-12-16',
    ativo: true,
    direto: true,
    mensagens: [
      'Pessoal, uma coisa que eu queria pedir pra vocês: *quem emitiu alguma passagem aproveitando aquelas datas de feriado que a gente manda aqui, conta pra gente no grupo!* Pode mandar print, falar pra onde vai, o que quiser. A gente fica muito feliz de ver vocês aproveitando',
      'Gente, se alguém aí viu uma passagem bater o menor valor histórico aqui no grupo e correu pra emitir, compartilha com a gente! Manda o print ou só fala o trecho e quanto pagou. Eu fico feliz em saber que, com essas dicas, vocês conseguiram fazer viagens acontecer',
      'Queria saber de vocês: já emitiu alguma passagem que viu aqui? Conta pra gente sempre que isso acontecer, quantas milhas usou e quanto ia pagar se fosse em dinheiro. Eu fico feliz em ver esses relatos',
      'Pessoal, quem já viajou com uma passagem que saiu de uma dica daqui, manda uma foto da viagem no grupo! É muito legal ver as emissões virando viagem de verdade',
    ],
  },
  {
    id: 'news',
    grupo: 'cdv_ofertas',
    diaSemana: 0, // domingo
    hora: '21:00',
    inicio: '2026-12-13',
    ativo: true,
    direto: true,
    mensagens: [
      'Pessoal, sempre que vocês fizerem uma compra bonificada que a gente mandou aqui no grupo, conta pra gente! Pode mandar o print ou falar quantos pontos ganhou. Saber que as dicas estão rendendo pontos pra vocês é o que mais me deixa feliz',
      'Gente, sempre que vocês aproveitarem alguma dica, oportunidade ou promoção que a gente manda aqui, falem lá no grupo da Comunidade que aproveitaram. Isso estimula as outras pessoas a verem se aquela promoção serve pra elas também, e pra gente é muito importante saber que vocês estão tendo sucesso na jornada de vocês',
      'Pessoal, sempre que vocês usarem alguma ferramenta do Painel do Viajante, falem pra gente aqui no grupo. A gestão de milhas, os alertas de compras bonificadas ou de passagens, o comparador de cartões, a busca por sala VIP... Enfim, usou e ajudou? Conta pra gente que eu quero muito saber',
      'Pessoal, é muito importante pra mim ter o feedback de vocês sobre o que vocês já aproveitaram aqui no Clube. Então, fez uma emissão, conseguiu organizar uma viagem que não saía do papel, aproveitou uma promoção, usou o Painel do Viajante? Conta aqui no grupo. Pode mandar print também',
    ],
  },
];

// Instante (ms) de uma data AAAA-MM-DD no horario HH:MM de Sao Paulo.
function instanteSP(dataISO, hora) {
  return new Date(dataISO + 'T' + hora + ':00' + OFFSET_SP).getTime();
}

// Data AAAA-MM-DD (calendario de Sao Paulo) de um instante em ms.
function dataSP(ms) {
  return new Date(ms - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Dia da semana (0 = domingo) de uma data AAAA-MM-DD.
function diaDaSemana(dataISO) {
  return new Date(dataISO + 'T12:00:00Z').getUTCDay();
}

// Proxima ocorrencia da serie a partir de `agoraMs` (inclusive): o primeiro
// diaSemana/hora que ainda nao passou e que nao e anterior ao `inicio`.
// Devolve { data: 'AAAA-MM-DD', dispararEm: ms, indice, mensagem } ou null.
export function proximaOcorrencia(serie, agoraMs) {
  if (!serie || !serie.inicio || !Array.isArray(serie.mensagens) || !serie.mensagens.length) return null;
  const agora = Number.isFinite(agoraMs) ? agoraMs : Date.now();
  let data = dataSP(agora);
  if (data < serie.inicio) data = serie.inicio;
  for (let i = 0; i < 15; i++) {
    if (diaDaSemana(data) === serie.diaSemana) {
      const ms = instanteSP(data, serie.hora);
      if (ms >= agora) {
        const m = mensagemDaOcorrencia(serie, data);
        if (!m) return null;
        return { data, dispararEm: ms, indice: m.indice, mensagem: m.mensagem };
      }
    }
    data = new Date(new Date(data + 'T12:00:00Z').getTime() + DIA_MS).toISOString().slice(0, 10);
  }
  return null;
}

// Mensagem que sai na ocorrencia da data AAAA-MM-DD: indice =
// (semanas desde o inicio) % numero de mensagens. Data antes do inicio = null.
export function mensagemDaOcorrencia(serie, dataISO) {
  if (!serie || !Array.isArray(serie.mensagens) || !serie.mensagens.length) return null;
  const base = new Date(serie.inicio + 'T12:00:00Z').getTime();
  const alvo = new Date(dataISO + 'T12:00:00Z').getTime();
  if (!Number.isFinite(base) || !Number.isFinite(alvo) || alvo < base) return null;
  const semanas = Math.floor((alvo - base) / SEMANA_MS);
  const indice = semanas % serie.mensagens.length;
  return { indice, mensagem: serie.mensagens[indice] };
}

// Id deterministico do agendamento de uma ocorrencia.
export function idDaOcorrencia(serie, dataISO) {
  return 'rec-' + serie.id + '-' + dataISO;
}
