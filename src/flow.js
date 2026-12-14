import { logger } from './logger.js';
import { randomUUID, createHmac } from 'node:crypto';
import { isAllowedProvisionBox, selectProfilesForOlt } from './ixcClient.js';
import { fileURLToPath } from 'node:url';
import { reprovisionExisting } from './reprovision.js';
import { resolveProvisionProfiles } from './provisionProfiles.js';

import {
  confirmKeyboard,
  credentialsCopyKeyboard,
  locationKeyboard,
  oldFiberKeyboard,
  onuConfirmationKeyboard,
  portsKeyboard,
  provisionKeyboard,
  provisionedSignalKeyboard,
  retryPppoeKeyboard,
  retryProvisionKeyboard,
  rowsKeyboard,
  routerReplacementKeyboard,
  serviceKeyboard,
  signalKeyboard,
  signalResultKeyboard,
  swapEquipmentKeyboard,
  swapOldFiberKeyboard,
  titularityKeyboard,
} from './keyboards.js';
import {
  buildProvisionSuccessMessage,
  buildSummary,
  buildTitularitySuccessMessage,
  contractAddress,
  contractButtonLabel,
  formatAuthorizedOnu,
  formatContract,
  formatLogin,
  formatOnu,
  formatSignalReportEntry,
  profileMode,
  profileModeLabel,
  serviceLabel,
  short,
} from './format.js';

const sessions = new Map();
export const releaseFlowSession = (key) => sessions.delete(String(key));
const auditSalt = randomUUID();

export const classifyFlowError = (error) => {
  const text = String(error?.message || '');
  if (/Resposta invalida ao consultar/.test(text)) return 'ixc_invalid_response';
  if (/timeout|ETIMEDOUT|ECONNABORTED/i.test(`${error?.code || ''} ${text}`)) return 'timeout';
  if (/permiss|authoriz/i.test(text)) return 'permission';
  return 'operation_failed';
};

export const reportUncertainProvision = async (ctx, state, error) => {
  if (!(error?.provisionMutationStarted || state.moveRemovalStarted || state.moveOldRemoved || state.provisionApplied)) return false;
  state.step = 'provision_uncertain';
  await ctx.reply(error?.code === 'PROVISION_RESULT_UNCERTAIN'
    ? error.message
    : 'A operacao ja iniciou alteracoes no IXC, mas nao foi possivel confirmar a conclusao. Nao repita o provisionamento. Acione o NOC para conferir o cadastro e o equipamento.', provisionKeyboard());
  return true;
};

export const formatBoxIdentification = (boxes) => boxes.length
  ? `Caixas cadastradas proximas (ate 300 m):\n\n${boxes.map((box, i) => `${i + 1}. ${box.descricao || box.nome || 'Caixa sem nome'} — ${box.distanceMeters} m`).join('\n')}\n\nA mais proxima e uma candidata, nao uma identificacao garantida. Confira o ponto em campo: o GPS e as coordenadas do cadastro podem ter diferenca.\nEnvie outra localizacao para consultar novamente ou /cancelar para sair.`
  : 'Nao encontrei caixas ativas com coordenadas em ate 300 m. Envie a localizacao mais perto da caixa ou confira o cadastro com o NOC.';
const serialGuideImagePath = fileURLToPath(
  new URL('../assets/serial-onu-exemplo.png', import.meta.url)
);

const newSession = () => ({
  step: 'service',
  serviceType: null,
  swapEquipment: null,
  routerMacCleared: false,
  serialSuffix: null,
  matches: [],
  menuToken: null,
  onu: null,
  oldFiber: null,
  previousFiber: null,
  swapWithoutOldFiber: false,
  targetFibers: [],
  pendingAfterOldFiberRemoval: [],
  skipLoginAfterContractChoice: false,
  contractActivationWarning: null,
  macCleanupWarning: null,
  loginMacCleared: false,
  olt: null,
  box: null,
  dropPort: null,
  freePorts: [],
  client: null,
  contract: null,
  login: null,
  profile: null,
  provisionedOnu: null,
});

const sessionKey = (ctx) => String(ctx.chat?.id);

const getSession = (ctx) => {
  const key = sessionKey(ctx);
  if (!sessions.has(key)) sessions.set(key, newSession());
  return sessions.get(key);
};

const resetSession = (ctx) => {
  sessions.set(sessionKey(ctx), newSession());
  return sessions.get(sessionKey(ctx));
};

const processingSteps = new Set([
  'repro_processing', 'repro_loading', 'repro_client_loading',
  'titularity_processing',
  'router_replace_processing',
  'provisioning',
  'provisioned_signal_loading',
  'oldfiber_removing',
  'swap_oldfiber_removing',
  'mac_clear_processing',
]);

export const claimProcessingStep = (state, expectedStep, processingStep) => {
  if (state.step !== expectedStep) return false;
  state.step = processingStep;
  return true;
};

const answerBusyOrExpired = async (ctx, state) => {
  await ctx.answerCbQuery(
    processingSteps.has(state.step) ? 'Processo em andamento. Aguarde.' : 'Etapa expirada'
  );
};

const isExpiredCallbackQueryError = (error) =>
  error?.code === 400 &&
  /query is too old|query id is invalid|response timeout expired/i.test(
    String(error?.description || error?.message || '')
  );

export const answerCallbackQuerySafely = async (answerCbQuery, ...args) => {
  try {
    return await answerCbQuery(...args);
  } catch (error) {
    if (isExpiredCallbackQueryError(error)) {
      logger.warn('Callback antigo do Telegram ignorado; o fluxo continuou normalmente.');
      return undefined;
    }
    throw error;
  }
};

const mustChooseMessage = 'Use os botoes da mensagem anterior ou envie /cancelar para recomecar.';

const setMenuChoices = (state, rows, step) => {
  state.matches = rows;
  state.step = step;
  state.menuToken = randomUUID().replaceAll('-', '').slice(0, 12);
  return state.menuToken;
};

const clearMenuChoices = (state) => {
  state.matches = [];
  state.menuToken = null;
};

export const parseMenuCallback = (data, prefix) => {
  const match = String(data || '').match(new RegExp(`^${prefix}:([a-f0-9]{12}):(\\d+)$`, 'i'));
  if (!match) return null;
  return { token: match[1], value: Number.parseInt(match[2], 10) };
};

export const currentMenuCallbackValue = (state, prefix, expectedStep, data) => {
  const callback = parseMenuCallback(data, prefix);
  if (
    state.step !== expectedStep ||
    !callback ||
    callback.token !== state.menuToken
  ) {
    return null;
  }
  return callback.value;
};

export const selectContractByNumber = (state, text) => {
  if (state.step !== 'contract_choose' || !/^[1-9]\d*$/.test(text)) return null;
  const index = Number(text) - 1;
  const contract = state.matches.slice(0, 30)[index];
  if (!contract) return null;
  state.contract = contract;
  clearMenuChoices(state);
  state.step = 'login_lookup';
  return contract;
};

const ensureAllowed = (ctx, allowedIds) => {
  if (!allowedIds.length) return true;
  return allowedIds.includes(String(ctx.from?.id));
};

const askProvisionStart = async (ctx) => {
  await ctx.reply(
    'Opa! O que voce precisa fazer?',
    provisionKeyboard()
  );
};

const askSignalChoice = async (ctx) => {
  const state = resetSession(ctx);
  state.step = 'signal_choice';
  await ctx.reply('Como deseja verificar o sinal?', signalKeyboard());
};

const sendSignalReport = async (ctx, title, reports, options = {}) => {
  const entries = reports.map((report) => formatSignalReportEntry(report, options));
  const messages = [];
  let current = title;

  for (const entry of entries) {
    const candidate = `${current}\n\n${entry}`;
    if (candidate.length > 3500 && current !== title) {
      messages.push(current);
      current = entry;
    } else {
      current = candidate;
    }
  }
  messages.push(current);

  for (let index = 0; index < messages.length; index += 1) {
    const isLast = index === messages.length - 1;
    await ctx.reply(messages[index], isLast ? signalResultKeyboard() : undefined);
  }
};

const withBoxNames = async (ixc, fibers) =>
  typeof ixc.enrichFiberBoxNames === 'function'
    ? ixc.enrichFiberBoxNames(fibers)
    : fibers;

const showClientContractSignal = async (ctx, state, ixc) => {
  await ctx.reply('Consultando o relatorio de potencia...');
  const fibers = await withBoxNames(
    ixc,
    await ixc.findFiberClientsForContract(state.contract.id)
  );
  if (!fibers.length) {
    resetSession(ctx);
    await ctx.reply(
      `${formatContract(state.contract, state.client)}\nSem ONU cadastrada.`,
      signalResultKeyboard()
    );
    return;
  }

  const reports = await ixc.getFiberPowerReports(fibers);
  const title = [
    'Sinal do cliente',
    short(state.client?.razao),
    `Cliente: ${short(state.client?.id)} | Contrato: ${short(state.contract?.id)}`,
    `Endereco: ${contractAddress(state.contract, state.client)}`,
  ].join('\n');
  resetSession(ctx);
  await sendSignalReport(ctx, title, reports, { showBox: true });
};

const askServiceChoice = async (ctx) => {
  resetSession(ctx);
  await ctx.reply('Escolha o servico:', serviceKeyboard());
};

const isRouterReplacement = (state) =>
  state.serviceType === 'troca' && state.swapEquipment === 'router';

const askRouterReplacementConfirmation = async (ctx, state) => {
  state.step = 'router_replace_confirm';
  await ctx.reply(
    [
      'Confirmar troca do roteador:',
      `Cliente: ${short(state.client?.razao)}`,
      `Contrato: ${short(state.contract?.id)}`,
      `Endereco: ${contractAddress(state.contract, state.client)}`,
      `PPPoE: ${short(state.login?.login)}`,
      '',
      'O bot vai limpar somente o MAC do PPPoE e abrir a OS de troca do roteador.',
    ].join('\n'),
    routerReplacementKeyboard()
  );
};

export const buildSerialRequestMessage = (state) =>
  [
    serviceLabel(state.serviceType),
    '',
    (state.serviceType === 'troca' && state.swapEquipment === 'onu') || state.moveSwapOnu === true
      ? 'Digite no minimo 4 caracteres do campo SN do NOVO EQUIPAMENTO mostrado na foto.'
      : 'Para identificar a ONU, digite no minimo 4 caracteres do campo SN mostrado na foto.',
  ].join('\n');

const askSerial = async (ctx, state) => {
  state.step = 'serial';
  const message = buildSerialRequestMessage(state);

  try {
    await ctx.replyWithPhoto({ source: serialGuideImagePath }, { caption: message });
  } catch (error) {
    logger.error('Nao consegui enviar a imagem de exemplo do serial:', error?.message || error);
    await ctx.reply(message);
  }
};

export const normalizeSerialFragment = (value) => {
  const fragment = String(value || '').replace(/\s+/g, '').toUpperCase();
  return /^[A-Z0-9]{4,32}$/.test(fragment) ? fragment : null;
};

export const formatNearbyBoxLabel = (box) =>
  `${box.distanceMeters}m - ${box.descricao || box.nome || 'Caixa sem descricao'}`;

const documentDigits = (client) => String(client?.cnpj_cpf || '').replace(/\D/g, '');

export const validatePppoeCredentials = (client, login) => {
  const document = documentDigits(client);
  if (![11, 14].includes(document.length)) {
    return { valid: false, reason: 'documento_cliente', document };
  }

  const currentLogin = String(login?.login || '').trim().toUpperCase();
  const escapedDocument = document.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const contractVariation = '(?:[A-Z]|\\d{1,2})?';
  const acceptedLogin = new RegExp(
    `^${contractVariation}${escapedDocument}${contractVariation}$`
  );
  if (!acceptedLogin.test(currentLogin)) {
    return { valid: false, reason: 'login', document };
  }

  if (String(login?.senha || '') !== document.slice(0, 6)) {
    return { valid: false, reason: 'senha', document };
  }

  return { valid: true, document };
};

export const selectTechnicianProfiles = (profiles, defaultProfileId = '') => {
  const ordered = [
    ...profiles.filter((profile) => String(profile.id) === String(defaultProfileId)),
    ...profiles.filter((profile) => String(profile.id) !== String(defaultProfileId)),
  ];
  const selected = ['bridge', 'integrada']
    .map((mode) => ordered.find((profile) => profileMode(profile) === mode))
    .filter(Boolean);
  return selected.length ? selected : ordered;
};

const blockInvalidPppoe = async (ctx, state, validation) => {
  state.step = 'pppoe_blocked';
  const detail =
    validation.reason === 'login'
      ? `Login atual: ${short(state.login?.login)}\nPadrao: CPF/CNPJ do cliente.`
      : validation.reason === 'senha'
        ? 'A senha nao corresponde aos 6 primeiros digitos do CPF/CNPJ.'
        : 'O CPF/CNPJ do cliente esta ausente ou invalido no IXC.';

  await ctx.reply(
    `PPPoE fora do padrao.\n${detail}\n\nAcione o NOC para corrigir antes de continuar.`,
    retryPppoeKeyboard()
  );
};

const continueWithPendingOnus = async (ctx, state, ixc, onus) => {
  if (!onus.length) {
    state.step = 'serial';
    await ctx.reply(
      'ONU nao apareceu na fila. Reconecte a ONU, aguarde alguns segundos e envie o serial de novo.'
    );
    return;
  }

  const menuToken = setMenuChoices(state, onus, 'onu_choose');
  await ctx.reply(
    `ONUs encontradas: ${onus.length}\nEscolha pelo serial completo:`,
    rowsKeyboard(
      'onu',
      onus,
      (onu) =>
        `${onu.mac || onu.Chassi || 'sem serial'} - ${onu.olt_nome || onu.id_olt || 'OLT desconhecida'}`,
      menuToken
    )
  );
};

const askOldFiberRemoval = async (ctx, state) => {
  state.step = 'oldfiber_confirm';
  await ctx.reply(
    `${formatAuthorizedOnu(state.oldFiber)}\n\nPara mudar endereco, remova o cadastro antigo primeiro.`,
    oldFiberKeyboard()
  );
};

export const hasSwapBoxAndPort = (fiber) => Number(fiber?.id_caixa_ftth) > 0 && Number(fiber?.porta_ftth) > 0;
const missingSwapLocationMessage = 'Cliente sem caixa e porta no cadastro. Confirmar primeiro com o NOC. A troca foi interrompida sem remover a ONU.';

export const askSwapOldFiberRemoval = async (ctx, state) => {
  if (!isSgaOnu(state) && !hasSwapBoxAndPort(state.oldFiber)) {
    state.step = 'swap_lookup_blocked';
    await ctx.reply(missingSwapLocationMessage);
    return;
  }
  state.step = 'swap_oldfiber_confirm';
  await ctx.reply(
    `${formatAuthorizedOnu(state.oldFiber)}\n\n${isSgaOnu(state)
      ? 'Vou remover a ONU antiga e usar automaticamente a caixa sga-teste, sem definir porta.'
      : 'Vou remover a ONU antiga e usar a mesma caixa/porta.'}`,
    swapOldFiberKeyboard()
  );
};

const pickSingleOrAsk = async (ctx, state, rows, field, step, prefix, message, labelFn) => {
  if (rows.length === 1) {
    state[field] = rows[0];
    state.step = step;
    await ctx.reply(message(rows[0]));
    return true;
  }

  const menuToken = setMenuChoices(state, rows, `${prefix}_choose`);
  await ctx.reply('Escolha uma opcao:', rowsKeyboard(prefix, rows, labelFn, menuToken));
  return false;
};

export const sendContractOptions = async (ctx, contracts, client, prefix, token) => {
  const visible = contracts.slice(0, 30);
  for (let offset = 0; offset < visible.length; offset += 5) {
    const text = visible.slice(offset, offset + 5).map((c, i) => `${offset + i + 1}. ${formatContract(c, client)}`).join('\n\n');
    await ctx.reply(text, offset + 5 >= visible.length ? rowsKeyboard(prefix, visible, (c, i) => contractButtonLabel(c, client, i), token) : undefined);
  }
};

const askContractChoice = async (ctx, state, contracts, client) => {
  if (contracts.length === 1) {
    state.contract = contracts[0];
    state.step = 'login_lookup';
    await ctx.reply(
      `Cliente: ${short(client.razao)}\n\n${formatContract(contracts[0], client)}\n\nBuscando PPPoE...`
    );
    return true;
  }

  const menuToken = setMenuChoices(state, contracts, 'contract_choose');

  await ctx.reply(`Cliente: ${short(client.razao)}\nEscolha o contrato pelo endereco:`);
  await sendContractOptions(ctx, contracts, client, 'contract', menuToken);
  return false;
};

const askLoginForContract = async (ctx, state, ixc) => {
  const logins = await ixc.findPppoeLoginsByContract(state.contract.id);
  if (!logins.length) {
    state.step = 'login_id';
    await ctx.reply('Nao achei PPPoE. Envie o ID do login.');
    return;
  }

  await pickSingleOrAsk(
    ctx,
    state,
    logins,
    'login',
    state.serviceType === 'titularidade' ? 'titularity_lookup' : 'profile_lookup',
    'login',
    (login) =>
      state.serviceType === 'titularidade'
        ? `PPPoE: ${formatLogin(login)}\n\nPreparando transferencia...`
        : isRouterReplacement(state)
          ? `PPPoE: ${formatLogin(login)}\n\nPreparando troca do roteador...`
        : `PPPoE: ${formatLogin(login)}\n\nBuscando scripts...`,
    (login) => `${login.id} - ${login.login}`
  );

  if (state.login) {
    await validateAndContinuePppoe(ctx, state, ixc);
  }
};

export const handleSwapAfterContractChoice = async (ctx, state, ixc) => {
  const oldFibers = await withBoxNames(
    ixc,
    await ixc.findSwapFiberClients(state.contract.id)
  );
  if (!oldFibers.length) {
    state.oldFiber = null;
    state.swapWithoutOldFiber = false;
    state.step = 'swap_lookup_blocked';
    await ctx.reply('Nao consegui localizar o cadastro de fibra antigo pelo contrato e pelos logins. Para preservar a caixa e a porta, a troca foi interrompida sem alterar o equipamento. Acione o NOC para conferir o vinculo e depois reinicie a troca.');
    return true;
  }

  state.swapWithoutOldFiber = false;
  if (oldFibers.length === 1) {
    state.oldFiber = oldFibers[0];
    await askLoginForContract(ctx, state, ixc);
    return true;
  }

  const menuToken = setMenuChoices(state, oldFibers, 'swap_oldonu_choose');
  await ctx.reply(
    'Escolha a ONU antiga:',
    rowsKeyboard(
      'swapoldonu',
      oldFibers,
      (onu) =>
        `${onu.id} - ${onu.mac || 'sem serial'} - caixa ${onu.caixa_nome || 'sem nome'} porta ${onu.porta_ftth || '-'}`,
      menuToken
    )
  );
  return true;
};

const normalizeContractStatus = (value) =>
  short(value, '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();

const isContractActive = (contract) => {
  const status = normalizeContractStatus(contract?.status);
  return status === 'A' || status === 'ATIVO' || status === 'ACTIVE';
};

const isContractPreActivation = (contract) => {
  const status = normalizeContractStatus(contract?.status);
  return [
    'P',
    'PRE ATIVACAO',
    'PRE-ATIVACAO',
    'PRE ATIVO',
    'PRE-ATIVO',
  ].includes(status);
};

export const filterContractsForService = (contracts, serviceType) => {
  const rows = Array.isArray(contracts) ? contracts : [];
  if (serviceType === 'instalacao') return rows.filter(isContractPreActivation);
  if (serviceType === 'signal') return rows.filter(isContractActive);
  return rows.filter((contract) => isContractActive(contract) || isContractPreActivation(contract));
};

const isTransientIxcError = (error) =>
  ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(error?.code);

const refreshSelectedContract = async (state, ixc) => {
  if (!state.contract?.id) return;

  let currentContract;
  try {
    currentContract = await ixc.read('cliente_contrato', state.contract.id);
  } catch (error) {
    if (isTransientIxcError(error) && normalizeContractStatus(state.contract?.status)) {
      logger.warn(
        `IXC oscilou ao reler o contrato ${state.contract.id}; usando o status obtido na selecao.`
      );
      return;
    }
    throw error;
  }
  if (currentContract) {
    state.contract = {
      ...state.contract,
      ...currentContract,
      cidade_nome: currentContract.cidade_nome || state.contract.cidade_nome,
    };
  }
};

const activateContractWithWarning = async (ctx, state, ixc) => {
  if (!['instalacao', 'titularidade'].includes(state.serviceType)) return;

  await refreshSelectedContract(state, ixc);

  if (isContractActive(state.contract)) {
    logger.log(`Contrato ${short(state.contract?.id)} ja estava ativo.`);
    return;
  }

  const response = await ixc.activateContract(state.contract.id);
  if (response?.type === 'error') {
    state.contractActivationWarning = response.message;
    logger.error(`Nao foi possivel ativar o contrato ${state.contract.id}: ${response.message}`);
    return;
  }

  logger.log(`Contrato ${state.contract.id} ativado pelo bot.`);
};

export const clearLoginMacWithWarning = async (ctx, state, ixc) => {
  if (
    !['troca', 'mudanca'].includes(state.serviceType) ||
    !state.login?.id ||
    state.loginMacCleared
  ) return;

  const response = await ixc.clearLoginMac(state.login.id);
  if (response?.type === 'error') {
    state.macCleanupWarning = response.message;
    logger.error(`Nao foi possivel limpar o MAC do login ${state.login.id}: ${response.message}`);
    return;
  }

  state.loginMacCleared = true;
  logger.log(`MAC do login ${state.login.id} limpo pelo bot.`);
};

export const completeStandaloneMacClear = async (ctx, state, ixc, config) => {
  if (!claimProcessingStep(state, 'mac_clear_confirm', 'mac_clear_processing')) return false;
  try {
    await ctx.reply('Limpando o MAC do login selecionado. Aguarde, nao precisa clicar novamente.');
    const contract = await ixc.read('cliente_contrato', state.contract.id);
    const login = await ixc.read('radusuarios', state.login.id);
    if (!contract || String(contract.id_cliente) !== String(state.client.id) || !isContractActive(contract) ||
        !login || String(login.id_contrato) !== String(contract.id) || String(login.id_cliente) !== String(state.client.id)) {
      throw new Error('O vinculo do cliente, contrato ou login mudou. Reinicie a consulta.');
    }
    if (config.dryRun) {
      state.step = 'mac_clear_done';
      await ctx.reply('Simulacao: nenhum MAC foi alterado.', provisionKeyboard());
      return true;
    }
    const result = await ixc.clearLoginMac(login.id);
    if (result?.type !== 'success') throw new Error('O IXC nao confirmou a limpeza. Confira o login antes de tentar novamente.');
    const verified = await ixc.read('radusuarios', login.id);
    if (!verified || !Object.hasOwn(verified, 'mac') || String(verified.mac || '').trim() !== '' ||
        String(verified.id_contrato) !== String(contract.id)) {
      throw new Error('A limpeza foi solicitada, mas nao foi possivel confirmar o MAC vazio no IXC. Confira o login com o NOC.');
    }
    state.step = 'mac_clear_done';
    logger.log(JSON.stringify({ event: 'standalone_mac_clear', at: new Date().toISOString(), clientId: state.client.id, contractId: contract.id, loginId: login.id }));
    await ctx.reply(`MAC limpo e conferido no IXC.\nContrato: ${contract.id}\nEndereco: ${contractAddress(contract, state.client)}\nLogin: ${login.login}`, provisionKeyboard());
    return true;
  } catch (error) {
    state.step = 'mac_clear_failed';
    await ctx.reply(`Nao confirmei a limpeza do MAC. ${error.message}`, provisionKeyboard());
    return false;
  }
};

const askStandaloneMacConfirmation = async (ctx, state) => {
  const token = setMenuChoices(state, [state.login], 'mac_clear_confirm');
  await ctx.reply(`Cliente: ${state.client.razao}\n${formatContract(state.contract, state.client)}\nLogin: ${state.login.login}\n\nConfirma limpar o MAC deste login? Nenhuma ONU sera removida. Para cancelar, envie /cancelar.`,
    rowsKeyboard('clearmacconfirm', [state.login], () => 'Confirmar limpeza do MAC', token));
};

const clearTitularityLoginMacsWithWarning = async (ctx, state, ixc) => {
  const oldLoginId = state.oldFiber?.id_login;
  const newLoginId = state.login?.id;
  const loginIds = [...new Set([oldLoginId, newLoginId].filter((id) => id && id !== '0').map(String))];

  if (!oldLoginId || oldLoginId === '0') {
    state.macCleanupWarning = 'Cadastro de fibra antigo sem ID de login vinculado.';
    logger.error(state.macCleanupWarning);
  }

  for (const loginId of loginIds) {
    const label = String(loginId) === String(oldLoginId) ? 'antigo' : 'novo';
    try {
      const response = await ixc.clearLoginMac(loginId);
      if (response?.type === 'error') throw new Error(response.message);
      logger.log(`MAC do login ${label} ${loginId} limpo pelo bot.`);
    } catch (error) {
      const warning = `Login ${loginId}: ${String(error?.message || error)}`;
      state.macCleanupWarning = [state.macCleanupWarning, warning].filter(Boolean).join(' | ');
      logger.error(`Nao foi possivel limpar o MAC do login ${label}: ${warning}`);
    }
  }
};

const moveFiberMatches = (fiber, state) => String(fiber.id_login) === String(state.login.id) &&
  (['', '0'].includes(String(fiber.id_contrato ?? '').trim()) || String(fiber.id_contrato) === String(state.contract.id));

export const findMoveOldFiber = async (state, ixc) => {
  const login = await ixc.read('radusuarios', state.login.id);
  if (!login || String(login.id) !== String(state.login.id) ||
      String(login.id_contrato) !== String(state.contract.id) || String(login.id_cliente) !== String(state.client.id)) {
    throw Object.assign(Error('O vinculo do login com cliente e contrato mudou. Reinicie a consulta ou confirme com o NOC. Nada foi removido.'), { code: 'MOVE_LOGIN_MISMATCH' });
  }
  const fibers = await ixc.findFiberClientsByLogin(state.login.id);
  // Nao escolher arbitrariamente entre varias ONUs nem ignorar contrato conflitante.
  if (fibers.length !== 1 || !moveFiberMatches(fibers[0], state)) {
    throw Object.assign(Error('Nao foi possivel identificar uma unica ONU neste login e contrato. Confirme o cadastro com o NOC. Nada foi removido.'), {
      code: fibers.length === 0 ? 'MOVE_FIBER_MISSING' : fibers.length > 1 ? 'MOVE_FIBER_AMBIGUOUS' : 'MOVE_FIBER_CONFLICT',
      fiberCount: fibers.length,
    });
  }
  return fibers[0];
};

const continueAfterValidatedPppoe = async (ctx, state, ixc) => {
  if (state.serviceType === 'mudanca' && state.moveSwapOnu !== undefined && !state.oldFiber) {
    try {
      state.oldFiber = await findMoveOldFiber(state, ixc);
    } catch (error) {
      state.step = 'move_blocked';
      logger.warn({ event: 'move_blocked', reason: error.code || 'MOVE_LOOKUP_FAILED', contractId: state.contract.id, loginId: state.login.id, fiberCount: error.fiberCount, swapEquipment: state.moveSwapOnu ? 'Sim' : 'Nao' });
      await ctx.reply(error.code?.startsWith('MOVE_') ? error.message : 'Nao consegui conferir o cadastro antigo no IXC. Confirme com o NOC. Nada foi removido.');
      return;
    }
    if (state.moveSwapOnu) { await askSerial(ctx, state); return; }
    state.serialSuffix = state.oldFiber.mac;
    const pending = (await ixc.findPendingOnusBySerialSuffix(state.serialSuffix)).filter(o => String(o.mac || o.Chassi).toUpperCase() === String(state.oldFiber.mac).toUpperCase());
    if (!pending.length) {
      state.step = 'move_blocked';
      logger.warn({ event: 'move_blocked', reason: 'MOVE_ONU_NOT_PENDING', contractId: state.contract.id, loginId: state.login.id, fiberId: state.oldFiber.id, swapEquipment: 'Nao' });
      await ctx.reply('A ONU atual ainda nao apareceu como pendente no destino. Conecte-a no novo endereco e reinicie a consulta. Se continuar sem aparecer, acione o NOC. Nada foi removido.');
      return;
    }
    await continueWithPendingOnus(ctx, state, ixc, pending);
    return;
  }
  if (isRouterReplacement(state)) {
    await askRouterReplacementConfirmation(ctx, state);
    return;
  }
  if (state.serviceType === 'titularidade') {
    await prepareTitularityProfile(ctx, state, ixc);
    return;
  }
  if (state.serviceType === 'troca' && state.oldFiber?.id) {
    state.profileBeforeSwap = true;
    await askProfile(ctx, state, ixc);
    return;
  }
  await clearLoginMacWithWarning(ctx, state, ixc);
  await askProfile(ctx, state, ixc);
};

export const completeRouterReplacement = async (ctx, state, ixc, config) => {
  if (
    !['router_replace_confirm', 'router_replace_processing'].includes(state.step) ||
    !isRouterReplacement(state)
  ) {
    await ctx.reply('Etapa expirada. Envie /provisionar.');
    return false;
  }

  state.step = 'router_replace_processing';

  if (config.dryRun) {
    resetSession(ctx);
    await ctx.reply('DRY_RUN ativo: o MAC nao foi limpo e a OS nao foi criada.');
    return true;
  }

  state.step = 'router_replace_processing';
  await ctx.reply('Limpando o MAC do PPPoE e abrindo a OS...');
  try {
    const clearResponse = await ixc.clearLoginMac(state.login.id);
    if (clearResponse?.type === 'error') {
      throw new Error(clearResponse.message || 'O IXC recusou a limpeza do MAC.');
    }
    state.routerMacCleared = true;

    const osResult = await ixc.createAndCloseRouterReplacementOs({
      client: state.client,
      contract: state.contract,
      login: state.login,
      address: contractAddress(state.contract, state.client),
    });
    if (!osResult?.serviceOrder?.id) {
      throw new Error('O IXC nao retornou a ordem de servico da troca do roteador.');
    }

    await ctx.reply(
      `Troca do roteador concluida.\nMAC do PPPoE limpo.\nOS ${osResult.serviceOrder.id} aberta e finalizada.`
    );
    resetSession(ctx);
    return true;
  } catch (error) {
    const reason = String(error?.message || error).slice(0, 350);
    if (state.routerMacCleared) {
      resetSession(ctx);
      await ctx.reply(`MAC do PPPoE foi limpo, mas a OS nao foi concluida.\nMotivo: ${reason}`);
    } else {
      state.step = 'router_replace_confirm';
      await ctx.reply(`Nao consegui limpar o MAC. Nenhuma OS foi aberta.\nMotivo: ${reason}`);
    }
    return false;
  }
};

const validateAndContinuePppoe = async (ctx, state, ixc) => {
  const validation = validatePppoeCredentials(state.client, state.login);
  if (!validation.valid) {
    await blockInvalidPppoe(ctx, state, validation);
    return false;
  }
  await continueAfterValidatedPppoe(ctx, state, ixc);
  return true;
};

const askTitularityTransfer = async (ctx, state, ixc) => {
  const targetFibers = await withBoxNames(
    ixc,
    await ixc.findFiberClientsByLogin(state.login.id)
  );
  state.targetFibers = targetFibers.filter(
    (fiber) => String(fiber.id) !== String(state.oldFiber?.id)
  );
  state.step = 'titularity_confirm';

  const conflictMessage = state.targetFibers.length
    ? [
        '',
        'ATENCAO: o login novo ja possui ONU cadastrada:',
        ...state.targetFibers.map((fiber) => formatAuthorizedOnu(fiber)),
        '',
        'Ao confirmar, essa ONU sera desautorizada e o cadastro sera removido antes da transferencia.',
      ].join('\n')
    : '';

  await ctx.reply(
    `${formatAuthorizedOnu(state.oldFiber)}${conflictMessage}\n\nTransferir para o novo cliente?`,
    titularityKeyboard(state.targetFibers.length > 0)
  );
};

export const findExistingTitularityProfile = async (ixc, oldFiber) => {
  const profileId = String(oldFiber?.id_perfil || '').trim();
  if (!profileId || profileId === '0') return null;
  return ixc.read('radpop_radio_cliente_fibra_perfil', profileId);
};

const prepareTitularityProfile = async (ctx, state, ixc) => {
  await loadOlt(state, ixc);
  const profile = await findExistingTitularityProfile(ixc, state.oldFiber);

  if (profile) {
    state.profile = profile;
    await ctx.reply(`Script mantido: ${short(profile.nome)} (ID ${profile.id})`);
    await askTitularityTransfer(ctx, state, ixc);
    return;
  }

  await ctx.reply('A ONU atual esta sem script valido. Escolha o script para continuar.');
  await askProfile(ctx, state, ixc);
};

const finishTitularityTransfer = async (ctx, state, ixc, config) => {
  for (const targetFiber of state.targetFibers || []) {
    await ixc.removeAuthorizedOnu(targetFiber.id);
    logger.log(`ONU conflitante ${targetFiber.id} removida do login novo.`);
  }

  await activateContractWithWarning(ctx, state, ixc);
  await clearTitularityLoginMacsWithWarning(ctx, state, ixc);

  const patch = {
    id_contrato: short(state.contract?.id, ''),
    id_login: short(state.login?.id, ''),
    nome: short(state.client?.razao || state.login?.login || state.oldFiber?.nome, ''),
    endereco_padrao_cliente: 'S',
    id_perfil: short(state.profile?.id, ''),
  };

  const response = await ixc.transferFiberClient(state.oldFiber.id, patch);
  const updatedFiber = (await ixc.read('radpop_radio_cliente_fibra', state.oldFiber.id)) || {
    ...state.oldFiber,
    ...patch,
  };
  updatedFiber.caixa_nome ||= state.oldFiber?.caixa_nome || '';

  await ctx.reply(
    buildTitularitySuccessMessage(state, updatedFiber),
    credentialsCopyKeyboard(state.login?.login, state.login?.senha)
  );
  if (config.ixc.os.enabled) {
    try {
      const osResult = await ixc.createAndCloseProvisioningOs({
        client: state.client,
        contract: state.contract,
        login: state.login,
        fiberId: updatedFiber.id,
        signal: null,
        box: updatedFiber.caixa_nome || 'Nome nao encontrado',
        port: updatedFiber.porta_ftth,
        serial: updatedFiber.mac,
        address: contractAddress(state.contract, state.client),
      });
      if (osResult) logger.log(`OS ${osResult.serviceOrder.id} finalizada para a fibra ${updatedFiber.id}.`);
    } catch (error) {
      state.osWarning = String(error?.message || error);
      logger.error('Titularidade concluida, mas a OS falhou:', state.osWarning);
    }
  }
  if (state.contractActivationWarning) {
    await ctx.reply(`Aviso: verifique manualmente a ativacao do contrato. Motivo: ${state.contractActivationWarning}`);
  }
  if (response?.type === 'error') {
    await ctx.reply(`Aviso do IXC: ${response.message}`);
  }
  if (state.macCleanupWarning) {
    await ctx.reply(`Aviso: verifique manualmente a limpeza do MAC do login antigo. Motivo: ${state.macCleanupWarning}`);
  }
  state.provisionedOnu = updatedFiber;
  state.step = 'provisioned_signal_ready';
  await ctx.reply(
    'Quando a OLT e o IXC terminarem de sincronizar, clique abaixo para conferir o sinal.',
    provisionedSignalKeyboard()
  );
};

const enrichCityNames = async (ixc, records) => {
  const list = Array.isArray(records) ? records : [records];
  const cityIds = [...new Set(list.map((record) => record?.cidade).filter(Boolean))];
  const names = new Map();

  await Promise.all(
    cityIds.map(async (cityId) => {
      names.set(String(cityId), await ixc.findCityName(cityId));
    })
  );

  for (const record of list) {
    if (record?.cidade) record.cidade_nome = names.get(String(record.cidade)) || '';
  }
};

export const sendProvisionSignal = async (ctx, ixc, fiber, confirmedSignal) => {
  let signal = confirmedSignal;
  try {
    if (!signal) {
      if (!fiber?.id) throw new Error('ONU sem ID para consultar sinal');
      signal = await ixc.getOnuPowerSummary(fiber.id);
    }
  } catch (error) {
    logger.error('Sinal apos provisionamento indisponivel:', error?.message || error);
  }
  try {
    await ctx.reply(formatSignalReportEntry({
      fiber: { nome: 'Sinal da ONU' },
      signal,
      status: 'Sem leitura no momento. Consulte novamente em Verificar sinal.',
    }));
  } catch (error) {
    logger.error('Nao consegui enviar o sinal ao tecnico:', error?.message || error);
  }
  return signal || null;
};

export const POST_PROVISION_SIGNAL_DELAY_MS = 5000;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const sendDelayedProvisionSignal = async (ctx, ixc, fiber, waitFn = wait) => {
  await waitFn(POST_PROVISION_SIGNAL_DELAY_MS);
  return sendProvisionSignal(ctx, ixc, fiber);
};

const selectByCallback = async (ctx, prefix, expectedStep, field, nextStep, nextMessage) => {
  const state = getSession(ctx);
  const index = currentMenuCallbackValue(state, prefix, expectedStep, ctx.callbackQuery.data);
  const selected = index === null ? null : state.matches[index];
  if (!selected) {
    await ctx.answerCbQuery('Opcao expirada. Envie /provisionar.');
    return null;
  }

  state[field] = selected;
  clearMenuChoices(state);
  state.step = nextStep;
  await ctx.answerCbQuery('Selecionado');
  await ctx.reply(nextMessage(selected));
  return selected;
};

export const validateMoveDestination = async (state, ixc, payload, { waitFn = wait, onRetry = async () => {} } = {}) => {
  if (state.moveOldRemoved || state.moveRemovalStarted) throw Error('A remocao da ONU antiga ja foi iniciada nesta tentativa. Acione o NOC para conferir antes de repetir.');
  const old = await ixc.read('radpop_radio_cliente_fibra', state.oldFiber?.id);
  if (!old || ['id_login', 'id_contrato', 'mac', 'id_transmissor', 'id_caixa_ftth', 'porta_ftth'].some(k => String(old[k] || '') !== String(state.oldFiber[k] || '')) || !moveFiberMatches(old, state)) throw Error('Cadastro antigo mudou. Nada foi removido. Reinicie a consulta.');
  const login = await ixc.read('radusuarios', state.login.id);
  if (String(login?.id_contrato) !== String(state.contract.id) || String(login?.id_cliente) !== String(state.client.id)) throw Error('Vinculo do login mudou. Nada foi removido.');
  const box = await ixc.read('rad_caixa_ftth', state.box.id);
  if (!box || box.status !== 'A' || (isSgaOnu(state) ? !isSgaDefaultBox(box) : !isAllowedProvisionBox(box, state.onu.id_olt))) throw Error('Caixa de destino indisponivel. Nada foi removido.');
  if (!isSgaOnu(state) && !(await ixc.findFreeBoxPorts(box)).map(String).includes(String(state.dropPort))) throw Error('Porta de destino ocupada. Nada foi removido.');
  if (!/^[1-9]\d*$/.test(String(state.onu?.id_olt || ''))) throw Error('OLT de destino invalida. Nada foi removido. Reinicie a consulta.');
  const serial = String(state.onu.mac || state.onu.Chassi).trim().toUpperCase();
  let destination;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const pending = await ixc.findPendingOnusBySerialSuffix(serial, { oltId: state.onu.id_olt });
    const exact = pending.filter(o => String(o.mac || o.Chassi).trim().toUpperCase() === serial);
    const matches = exact.filter(o => String(o.id_olt) === String(state.onu.id_olt)
      && String(o.slotno) === String(state.onu.slotno) && String(o.ponno) === String(state.onu.ponno));
    logger.info(JSON.stringify({ event: 'move_onu_validation', contract: state.contract.id,
      suffix: serial.slice(-4), olt: state.onu.id_olt, slot: state.onu.slotno, pon: state.onu.ponno,
      attempt, matches: matches.length, reason: !exact.length ? 'ONU ausente na consulta' : matches.length === 1 && exact.length === 1 ? 'Destino confirmado' : 'Destino diferente ou ambiguo' }));
    if (exact.length === 1 && matches.length === 1 && matches[0].id) { destination = matches[0]; break; }
    if (exact.length) throw Error('A consulta retornou uma localizacao diferente ou ambigua para a ONU. Nada foi removido. Reinicie a consulta para conferir o destino.');
    if (attempt < 3) { await onRetry(); await waitFn(5000); }
  }
  if (!destination) throw Error('O IXC nao confirmou a ONU como pendente na OLT de destino apos 3 consultas. Nada foi removido. Confira se a ONU esta conectada no destino ou se ja foi autorizada pelo IXC antes de tentar novamente.');
  // O ID da fila e opaco e pode mudar entre consultas; usar o retorno atual
  // apenas depois de confirmar serial completo, OLT, placa e PON sem ambiguidades.
  payload.pendingOnuId = destination.id;
  state.onu = destination;
  await ixc.prepareProvisionPayload(payload);
  await ixc.ensureOnuAuthorizationApiAvailable();
};

export const buildProvisionPayload = (state) => {
  if (String(state.onu?.id_olt || state.olt?.id) === '9' &&
      (!state.profile || !selectProfilesForOlt([state.profile], { id: '9' }, state.onu).length)) {
    throw new Error('Perfil incompativel com a OLT FiberHome de Cruzeiro. Selecione um perfil CRZ.');
  }
  const sga = isSgaOnu(state);
  if (sga && !isSgaDefaultBox(state.box)) {
    throw new Error('A ONU de Sao Goncalo precisa usar a caixa sga-teste validada.');
  }
  if (!sga && !isAllowedProvisionBox(state.box, state.onu?.id_olt || state.olt?.id)) {
    throw new Error('A caixa escolhida nao pertence ao Projeto importacao. Selecione outra caixa.');
  }

  return {
    pendingOnuId: state.onu?.id,
    clienteFibra: {
    radpop_estrutura: 'N',
    id_transmissor: short(state.olt?.id || state.onu?.id_olt, ''),
    id_caixa_ftth: short(state.box?.id, ''),
    id_projeto: short(state.box?.id_projeto, ''),
    porta_ftth: sga ? '0' : short(state.dropPort, ''),
    id_contrato: short(state.contract?.id, ''),
    id_login: short(state.login?.id, ''),
    nome: short(state.client?.razao || state.login?.login || state.onu?.mac, 'ONU provisionada pelo bot'),
    mac: short(state.onu?.mac || state.onu?.Chassi, ''),
    id_perfil: short(state.profile?.id, ''),
    comandos: short(state.profile?.comando || state.profile?.comandos, ''),
    ponid: short(state.onu?.ponid || state.onu?.ponno, ''),
    slotno: short(state.onu?.slotno, ''),
    ponno: short(state.onu?.ponno, ''),
    onu_numero: short(state.onu?.onu_numero, ''),
    onu_tipo: short(state.onu?.modelo, ''),
    service_port: '',
    id_chamado_radpop: '0',
    login_onu_cliente: 'admin',
    senha_onu_cliente: 'admin',
    porta_telnet_onu_cliente: '23',
    porta_web_onu_cliente: '80',
    tipo_autenticacao: 'MAC',
    endereco_padrao_cliente: 'S',
    },
  };
};

const loadOlt = async (state, ixc) => {
  if (state.olt) return;
  const oltId = state.onu?.id_olt || state.oldFiber?.id_transmissor;
  if (!oltId) return;

  try {
    state.olt = await ixc.read('radpop_radio', oltId);
  } catch {
    state.olt = {
      id: oltId,
      descricao: state.onu?.olt_nome || `OLT ${oltId}`,
      olt_nome: state.onu?.olt_nome || `OLT ${oltId}`,
    };
  }

  if (!state.olt) {
    state.olt = {
      id: oltId,
      descricao: state.onu?.olt_nome || `OLT ${oltId}`,
      olt_nome: state.onu?.olt_nome || `OLT ${oltId}`,
    };
  }
};

export const isSgaOnu = (state) =>
  String(state.onu?.id_olt || '') === '1105' &&
  (!state.olt?.id || String(state.olt.id) === '1105');

const isSgaDefaultBox = (box) => String(box?.id) === '49904' &&
  String(box?.id_transmissor) === '1105' && String(box?.id_projeto) === '37' &&
  box?.status === 'A' && String(box?.descricao || '').trim().toLowerCase() === 'sga-teste';

const loadSgaDefaultBox = async (ixc) => {
  const box = await ixc.read('rad_caixa_ftth', '49904');
  if (!isSgaDefaultBox(box)) throw new Error('A caixa sga-teste esta indisponivel ou foi alterada. Acione o NOC para conferir.');
  return box;
};

const continueAfterBoxSelection = async (ctx, state, ixc) => {
  if (state.serviceType === 'troca' && state.swapWithoutOldFiber && state.contract?.id) {
    await askLoginForContract(ctx, state, ixc);
  } else if (state.serviceType === 'mudanca' && state.login?.id) {
    await askProfile(ctx, state, ixc);
  } else if (state.serviceType === 'troca' && state.login?.id) {
    await askProfile(ctx, state, ixc);
  } else {
    state.step = 'client';
    await ctx.reply('Envie o ID do cliente.');
  }
};

export const selectSgaDefaultBox = async (ctx, state, ixc, validatedBox) => {
  if (!isSgaOnu(state)) return false;
  const box = validatedBox || await loadSgaDefaultBox(ixc);
  if (!isSgaDefaultBox(box)) throw new Error('Caixa padrao de Sao Goncalo invalida.');
  state.box = box;
  state.dropPort = '0';
  state.freePorts = [];
  clearMenuChoices(state);
  await ctx.reply('Sao Goncalo: caixa sga-teste selecionada automaticamente. Nao precisa informar caixa nem porta.', { reply_markup: { remove_keyboard: true } });
  await continueAfterBoxSelection(ctx, state, ixc);
  return true;
};

const askBoxLocation = async (ctx, state, ixc) => {
  if (await selectSgaDefaultBox(ctx, state, ixc)) return;
  state.step = 'box_location';
  const isVarjao = String(state.olt?.id || state.onu?.id_olt) === '1056';
  await ctx.reply(
    isVarjao
      ? 'Digite somente o numero da caixa. Exemplo: 1 para VRJ - 01-01 ou 66 para VRJ - 01-66.'
      : 'Envie sua localizacao para buscar caixas proximas ou digite o nome da caixa.',
    isVarjao ? { reply_markup: { remove_keyboard: true } } : locationKeyboard()
  );
};

const askFreePortChoice = async (ctx, state, ixc) => {
  await ctx.reply('Buscando portas livres...');
  const freePorts = await ixc.findFreeBoxPorts(state.box);
  state.freePorts = freePorts;

  if (!freePorts.length) {
    state.step = 'box_location';
    await ctx.reply(
      `Sem porta livre na caixa ${short(state.box?.descricao)}. Envie outra localizacao.`
    );
    return;
  }

  const menuToken = setMenuChoices(state, freePorts, 'port_choose');
  await ctx.reply(
    `Caixa: ${short(state.box.descricao)}\nEscolha uma porta livre:`,
    portsKeyboard(freePorts, menuToken)
  );
};

// Somente campos operacionais: nunca registrar texto livre, PPPoE, senha ou scripts.
export const flowAuditDetails = (state = {}) => ({
  clientId: state.client?.id, clientName: state.client?.razao,
  contractId: state.contract?.id, loginId: state.login?.id,
  serial: state.onu?.mac || state.provisionedOnu?.mac || state.oldFiber?.mac,
  olt: state.onu?.id_olt || state.olt?.id || state.oldFiber?.id_transmissor,
  boxId: state.box?.id, boxName: state.box?.descricao || state.box?.nome,
  port: state.dropPort, profileId: state.profile?.id,
  service: state.serviceType,
});

export const flowAuditAction = (ctx) => {
  const callback = String(ctx.callbackQuery?.data || '');
  const exact = {
    'confirm:yes': 'Confirmar provisionamento', 'confirm:no': 'Cancelar',
    'confirm:retry': 'Tentar novamente', 'signal:menu': 'Voltar ao menu',
    'provision:start': 'Abrir menu de provisionamento',
    'moveequipment:yes': 'Mudar endereco com troca de ONU',
    'moveequipment:no': 'Mudar endereco sem troca de ONU',
    'oldfiber:delete': 'Confirmar remocao antiga', 'swapoldfiber:delete': 'Confirmar remocao na troca',
  };
  if (exact[callback]) return exact[callback];
  const prefix = callback.split(':')[0];
  if (['box', 'port', 'contract', 'login', 'onu', 'profile', 'service', 'swapequipment', 'addressonu', 'reproconfirm', 'reprocontract', 'reprofiber', 'reproprofile', 'clearmacconfirm', 'maccontract', 'maclogin', 'signalcontract', 'signalbox', 'provisioned', 'routerreplace', 'titularity', 'swapoldonu', 'oldonu', 'titularoldonu', 'pppoe', 'signal', 'repro', 'clearmac', 'identifybox'].includes(prefix)) return prefix;
  const command = String(ctx.message?.text || '').trim().split(/\s/)[0];
  if (['/start', '/provisionar', '/cancelar', '/sinal', '/status', '/reprovisionar', '/limparmac', '/identificarcaixa'].includes(command)) return command;
  return ctx.message?.location ? 'Enviar localizacao' : callback ? 'Botao desconhecido' : 'Enviar resposta';
};

export const registerFlow = (bot, ixc, config) => {
  const continueAfterContractSelection = async (ctx, state) => {
    if (state.serviceType === 'troca' && !isRouterReplacement(state)) {
      await handleSwapAfterContractChoice(ctx, state, ixc);
      return;
    }
    await askLoginForContract(ctx, state, ixc);
  };

  bot.use(async (ctx, next) => {
    if (typeof ctx.answerCbQuery === 'function') {
      const originalAnswerCbQuery = ctx.answerCbQuery.bind(ctx);
      ctx.answerCbQuery = (...args) => answerCallbackQuerySafely(originalAnswerCbQuery, ...args);
    }
    return next();
  });

  bot.use(async (ctx, next) => {
    if (!ensureAllowed(ctx, config.allowedTelegramIds)) {
      await ctx.reply('Telegram nao autorizado.');
      return;
    }
    const initialState = getSession(ctx);
    const before = initialState.step;
    const audit = { session: createHmac('sha256', auditSalt).update(String(sessionKey(ctx))).digest('hex').slice(0, 16), action: flowAuditAction(ctx) };
    logger.log(JSON.stringify({ event: 'flow_input', ...audit, step: before, ...flowAuditDetails(initialState) }));
    const started = Date.now();
    let errorCode;
    try {
      return await next();
    } catch (error) {
      errorCode = classifyFlowError(error);
      throw error;
    } finally {
      const state = getSession(ctx);
      logger.log(JSON.stringify({
        event: 'flow_transition', at: new Date().toISOString(),
        ...audit, ...flowAuditDetails(state === initialState ? state : initialState),
        from: before, to: state.step,
        swapEquipment: state.serviceType === 'mudanca' && typeof state.moveSwapOnu === 'boolean' ? (state.moveSwapOnu ? 'Sim' : 'Nao') : undefined,
        input: ctx.callbackQuery ? 'button' : ctx.message?.location ? 'location' : 'message',
        durationMs: Date.now() - started, errorCode,
      }));
    }
  });

  bot.start(async (ctx) => {
    resetSession(ctx);
    await askProvisionStart(ctx);
  });

  bot.command('provisionar', async (ctx) => {
    await askServiceChoice(ctx);
  });

  bot.command('sinal', async (ctx) => {
    await askSignalChoice(ctx);
  });

  bot.command('cancelar', async (ctx) => {
    if (processingSteps.has(getSession(ctx).step)) {
      await ctx.reply('O processo ainda esta em andamento. Aguarde a confirmacao antes de iniciar outro.');
      return;
    }
    resetSession(ctx);
    await ctx.reply('Cancelado. Envie /provisionar para iniciar.');
  });

  bot.command('status', async (ctx) => {
    const state = getSession(ctx);
    await ctx.reply(`Etapa atual: ${state.step}`);
  });

  bot.action(/^provision:start$/, async (ctx) => {
    await ctx.answerCbQuery('Vamos la');
    await askServiceChoice(ctx);
  });

  bot.action(/^signal:start$/, async (ctx) => {
    await ctx.answerCbQuery('Verificar sinal');
    await askSignalChoice(ctx);
  });

  const startReprovision = async (ctx) => {
    if (processingSteps.has(getSession(ctx).step)) { await ctx.reply('Processo em andamento. Aguarde.'); return; }
    resetSession(ctx).step = 'repro_client_id';
    await ctx.reply('Reprovisionar: envie o ID do cliente.');
  };
  bot.command('reprovisionar', startReprovision);
  bot.action(/^repro:start$/, async ctx => { await ctx.answerCbQuery(); await startReprovision(ctx); });
  const confirmReprovision = async (ctx, state, mode) => {
    try {
      const resolved = await resolveProvisionProfiles(ixc, { oltId: state.reproFiber.id_transmissor, oldFiber: state.reproFiber, mode });
      if (!resolved.profile) {
        const token = setMenuChoices(state, resolved.choices, 'repro_profile_choose');
        await ctx.reply('O cadastro antigo esta sem script. A ONU e integrada ou bridge?', rowsKeyboard('reproprofile', resolved.choices, profileModeLabel, token));
        return;
      }
      state.reproProfile = resolved.profile;
      state.reproMode = resolved.mode;
    } catch (error) {
      state.step = 'repro_failed';
      await ctx.reply(`${error.message} Nada foi desprovisionado.`, provisionKeyboard());
      return;
    }
    const token = setMenuChoices(state, [state.reproFiber], 'repro_confirm');
    await ctx.reply(`${formatContract(state.contract, state.client)}\nLogin: ${state.login.login}\nSerial: ${state.reproFiber.mac}\nTipo: ${profileModeLabel(state.reproProfile)}\nScript: ${state.reproProfile.nome}\n\nConfirma desprovisionar e provisionar novamente este equipamento? A conexao sera interrompida durante o processo. Para cancelar, envie /cancelar.`, rowsKeyboard('reproconfirm', [state.reproFiber], () => 'Confirmar reprovisionamento', token));
  };
  bot.action(/^reproprofile:/, async ctx => {
    const state = getSession(ctx);
    const profile = await selectByCallback(ctx, 'reproprofile', 'repro_profile_choose', 'reproProfile', 'repro_loading', p => `Tipo: ${profileModeLabel(p)}`);
    if (profile) await confirmReprovision(ctx, state, profileMode(profile));
  });
  bot.action(/^reprocontract:/, async ctx => {
    const state = getSession(ctx);
    const contract = await selectByCallback(ctx, 'reprocontract', 'repro_contract_choose', 'contract', 'repro_loading', c => `${formatContract(c, state.client)}\nBuscando fibra do login. Aguarde...`);
    if (!contract) return;
    try {
      const logins = (await ixc.findPppoeLoginsByContract(contract.id)).filter(l => String(l.id_contrato) === String(contract.id) && String(l.id_cliente) === String(state.client.id));
      const candidates = [];
      for (const login of logins) {
        for (const fiber of await ixc.findFiberClientsByLogin(login.id)) {
          if (String(fiber.id_login) === String(login.id) && String(fiber.id_contrato) === String(contract.id)) candidates.push({ ...fiber, reproLogin: login });
        }
      }
      if (!candidates.length) { state.step = 'repro_failed'; await ctx.reply('Nao encontrei cadastro de fibra vinculado ao login deste contrato. Confirme com o NOC.', provisionKeyboard()); return; }
      if (candidates.length === 1) {
        state.reproFiber = candidates[0]; state.login = candidates[0].reproLogin;
        await confirmReprovision(ctx, state);
      } else {
        const token = setMenuChoices(state, candidates, 'repro_fiber_choose');
        await ctx.reply('Escolha o equipamento deste contrato:', rowsKeyboard('reprofiber', candidates, f => `${f.reproLogin.login} — ${f.mac}`, token));
      }
    } catch { state.step = 'repro_failed'; await ctx.reply('Nao consegui conferir o cadastro de fibra. Nada foi alterado. Reinicie a consulta.', provisionKeyboard()); }
  });
  bot.action(/^reprofiber:/, async ctx => {
    const state = getSession(ctx);
    const fiber = await selectByCallback(ctx, 'reprofiber', 'repro_fiber_choose', 'reproFiber', 'repro_loading', f => `Equipamento: ${f.mac}`);
    if (fiber) { state.login = fiber.reproLogin; await confirmReprovision(ctx, state); }
  });
  bot.action(/^reproconfirm:/, async ctx => {
    const state = getSession(ctx);
    if (currentMenuCallbackValue(state, 'reproconfirm', 'repro_confirm', ctx.callbackQuery.data) === null || !claimProcessingStep(state, 'repro_confirm', 'repro_processing')) { await answerBusyOrExpired(ctx, state); return; }
    await ctx.answerCbQuery('Aguarde');
    await ctx.reply('Reprovisionamento em andamento. Aguarde a confirmacao; nao clique novamente.');
    try {
      const result = await reprovisionExisting(ixc, {
        client: state.client, contract: state.contract, login: state.login,
        fiber: state.reproFiber, profile: state.reproProfile, mode: state.reproMode, dryRun: config.dryRun,
        onWaiting: () => ctx.reply('ONU desprovisionada. Aguardando 30 segundos para a OLT concluir a remocao. Depois vou provisionar novamente automaticamente. Aguarde; nao clique novamente.'),
      });
      state.step = 'repro_done';
      if (result.simulated) { await ctx.reply('Simulacao concluida. Nenhum equipamento foi alterado.', provisionKeyboard()); return; }
      state.provisionedOnu = result.fiber;
      state.step = 'provisioned_signal_ready';
      await ctx.reply(`IXC confirmou o reprovisionamento do equipamento ${result.fiber.mac}.\n${formatContract(state.contract, state.client)}\nAguarde a sincronizacao e use Conferir sinal para verificar a conexao.`, provisionedSignalKeyboard());
    } catch (error) {
      state.step = 'repro_failed';
      await ctx.reply(`Nao foi possivel concluir o reprovisionamento. ${error.message}\nNao repita sem conferir com o NOC.`, provisionKeyboard());
    }
  });

  const startMacClear = async (ctx) => {
    if (processingSteps.has(getSession(ctx).step)) {
      await ctx.reply('Processo em andamento. Aguarde a conclusao.');
      return;
    }
    const state = resetSession(ctx);
    state.step = 'mac_client_id';
    await ctx.reply('Limpar MAC: envie o ID do cliente.');
  };
  bot.command('limparmac', startMacClear);
  bot.action(/^clearmac:start$/, async (ctx) => {
    await ctx.answerCbQuery('Limpar MAC');
    await startMacClear(ctx);
  });
  bot.action(/^maccontract:/, async (ctx) => {
    const state = getSession(ctx);
    const contract = await selectByCallback(ctx, 'maccontract', 'mac_contract_choose', 'contract', 'mac_login_loading', c => `${formatContract(c, state.client)}\nBuscando login...`);
    if (!contract) return;
    const logins = (await ixc.findPppoeLoginsByContract(contract.id)).filter(l => String(l.id_contrato) === String(contract.id) && String(l.id_cliente) === String(state.client.id));
    if (!logins.length) {
      state.step = 'mac_clear_failed';
      await ctx.reply('Nao encontrei login vinculado a este cliente e contrato. Nenhum MAC foi alterado.', provisionKeyboard());
    } else if (logins.length === 1) {
      state.login = logins[0];
      await askStandaloneMacConfirmation(ctx, state);
    } else {
      const token = setMenuChoices(state, logins, 'mac_login_choose');
      await ctx.reply('Este contrato possui mais de um login. Escolha qual deve ter o MAC limpo:', rowsKeyboard('maclogin', logins, l => l.login, token));
    }
  });
  bot.action(/^maclogin:/, async (ctx) => {
    const state = getSession(ctx);
    if (await selectByCallback(ctx, 'maclogin', 'mac_login_choose', 'login', 'mac_login_selected', l => `Login: ${l.login}`)) await askStandaloneMacConfirmation(ctx, state);
  });
  bot.action(/^clearmacconfirm:/, async (ctx) => {
    const state = getSession(ctx);
    if (currentMenuCallbackValue(state, 'clearmacconfirm', 'mac_clear_confirm', ctx.callbackQuery.data) === null) {
      await answerBusyOrExpired(ctx, state);
      return;
    }
    await ctx.answerCbQuery('Aguarde a limpeza');
    await completeStandaloneMacClear(ctx, state, ixc, config);
  });

  const startBoxIdentification = async (ctx) => {
    if (processingSteps.has(getSession(ctx).step)) {
      await ctx.reply('O processo ainda esta em andamento. Aguarde a confirmacao.');
      return;
    }
    const state = resetSession(ctx);
    state.step = 'identify_box_location';
    await ctx.reply('Envie sua localizacao perto da caixa que deseja identificar. Esta consulta nao altera nenhum cadastro.', locationKeyboard());
  };
  bot.command('identificarcaixa', startBoxIdentification);
  bot.action(/^identifybox:start$/, async (ctx) => {
    await ctx.answerCbQuery('Identificar caixa');
    await startBoxIdentification(ctx);
  });

  bot.action(/^provisioned:signal$/, async (ctx) => {
    const state = getSession(ctx);
    if (!state.provisionedOnu?.id) {
      await answerBusyOrExpired(ctx, state);
      return;
    }
    if (!claimProcessingStep(state, 'provisioned_signal_ready', 'provisioned_signal_loading')) {
      await answerBusyOrExpired(ctx, state);
      return;
    }

    await ctx.answerCbQuery('Aguardando sincronizacao da ONU.');
    await ctx.reply('Aguardando sincronização da ONU. A medição começará em 5 segundos.');
    await sendDelayedProvisionSignal(ctx, ixc, state.provisionedOnu);
    resetSession(ctx);
  });

  bot.action(/^signal:/, async (ctx) => {
    const action = ctx.callbackQuery.data;
    if (action === 'signal:start') return;
    if (action === 'signal:again') {
      await ctx.answerCbQuery('Nova consulta');
      await askSignalChoice(ctx);
      return;
    }
    if (action === 'signal:menu' || action === 'signal:back') {
      await ctx.answerCbQuery('Voltando');
      resetSession(ctx);
      await askProvisionStart(ctx);
      return;
    }

    const state = getSession(ctx);
    if (state.step !== 'signal_choice') {
      await ctx.answerCbQuery('Opcao expirada');
      return;
    }

    if (action === 'signal:client') {
      state.step = 'signal_client_id';
      await ctx.answerCbQuery('Sinal do cliente');
      await ctx.reply('Envie o ID do cliente.');
      return;
    }

    state.step = 'signal_box_location';
    await ctx.answerCbQuery('Clientes de uma caixa');
    await ctx.reply('Envie sua localizacao para escolher a caixa.', locationKeyboard());
  });

  bot.action(/^signalbox:/, async (ctx) => {
    const state = getSession(ctx);
    const box = await selectByCallback(ctx, 'signalbox', 'signal_box_choose', 'box', 'signal_box_loading', (selected) =>
      `Caixa escolhida: ${short(selected.descricao)}`
    );
    if (!box) return;

    await ctx.reply('Consultando o sinal das ONUs da caixa...');
    const fibers = await ixc.findFiberClientsByBox(box.id);
    if (!fibers.length) {
      resetSession(ctx);
      await ctx.reply('Nao ha clientes cadastrados nessa caixa.', signalResultKeyboard());
      return;
    }

    const namedFibers = await ixc.enrichFiberClientNames(fibers);
    const reports = await ixc.getFiberPowerReports(namedFibers);
    resetSession(ctx);
    await sendSignalReport(
      ctx,
      `Sinal dos clientes da caixa\n${short(box.descricao)}\nClientes: ${reports.length}`,
      reports
    );
  });

  bot.action(/^signalcontract:/, async (ctx) => {
    const state = getSession(ctx);
    const contract = await selectByCallback(
      ctx,
      'signalcontract',
      'signal_contract_choose',
      'contract',
      'signal_contract_loading',
      (selected) => formatContract(selected, state.client)
    );
    if (!contract) return;
    await showClientContractSignal(ctx, state, ixc);
  });

  bot.action(/^service:/, async (ctx) => {
    const state = resetSession(ctx);
    state.serviceType = ctx.callbackQuery.data.replace('service:', '');
    await ctx.answerCbQuery('Servico selecionado');
    if (state.serviceType === 'mudanca') {
      state.step = 'move_equipment_choice';
      await ctx.reply('O cliente vai mudar tambem o equipamento (ONU)?', { reply_markup: { inline_keyboard: [[{ text: 'Sim', callback_data: 'moveequipment:yes' }, { text: 'Nao', callback_data: 'moveequipment:no' }]] } });
      return;
    }
    if (state.serviceType === 'troca') {
      state.step = 'swap_equipment_choice';
      await ctx.reply('Qual equipamento sera trocado?', swapEquipmentKeyboard());
      return;
    }
    await askSerial(ctx, state);
  });

  bot.action(/^moveequipment:(yes|no)$/, async ctx => {
    const state = getSession(ctx);
    if (state.step !== 'move_equipment_choice') { await answerBusyOrExpired(ctx, state); return; }
    state.moveSwapOnu = ctx.callbackQuery.data === 'moveequipment:yes';
    state.step = 'client';
    await ctx.answerCbQuery('Selecionado');
    await ctx.reply('Envie o ID do cliente.');
  });

  bot.action(/^swapequipment:/, async (ctx) => {
    const state = getSession(ctx);
    if (state.step !== 'swap_equipment_choice' || state.serviceType !== 'troca') {
      await ctx.answerCbQuery('Opcao expirada');
      return;
    }

    state.swapEquipment = ctx.callbackQuery.data.replace('swapequipment:', '');
    if (state.swapEquipment === 'onu') {
      await ctx.answerCbQuery('Trocar ONU');
      await askSerial(ctx, state);
      return;
    }
    if (state.swapEquipment === 'router') {
      state.step = 'client';
      await ctx.answerCbQuery('Trocar roteador');
      await ctx.reply('Envie o ID do cliente.');
      return;
    }
    await ctx.answerCbQuery('Opcao invalida');
  });

  bot.action(/^routerreplace:confirm$/, async (ctx) => {
    const state = getSession(ctx);
    if (!claimProcessingStep(state, 'router_replace_confirm', 'router_replace_processing')) {
      await answerBusyOrExpired(ctx, state);
      return;
    }
    await ctx.answerCbQuery('Processando. Aguarde.');
    await completeRouterReplacement(ctx, state, ixc, config);
  });

  bot.action(/^onu:/, async (ctx) => {
    const state = getSession(ctx);
    const onu = await selectByCallback(ctx, 'onu', 'onu_choose', 'onu', 'box_location', (selected) =>
      `ONU selecionada:\n${formatOnu(selected)}`
    );
    if (onu?.id_olt) await loadOlt(state, ixc);
    if (onu) {
      if (state.serviceType === 'mudanca') {
        state.step = 'address_onu_confirm';
        await ctx.reply('Confirma que esta e a ONU correta?', onuConfirmationKeyboard());
        return;
      }
      if (state.serviceType === 'troca') {
        state.step = 'client';
        await ctx.reply('Envie o ID do cliente.');
      } else {
        await askBoxLocation(ctx, state, ixc);
      }
    }
  });

  bot.action(/^oldonu:/, async (ctx) => {
    const state = getSession(ctx);
    const oldFiber = await selectByCallback(ctx, 'oldonu', 'oldonu_choose', 'oldFiber', 'oldfiber_confirm', (selected) =>
      formatAuthorizedOnu(selected)
    );
    if (!oldFiber) return;
    await askOldFiberRemoval(ctx, state);
  });

  bot.action(/^addressonu:/, async (ctx) => {
    const state = getSession(ctx);
    if (state.step !== 'address_onu_confirm' || !state.onu) {
      await ctx.answerCbQuery('Etapa expirada');
      return;
    }

    if (ctx.callbackQuery.data === 'addressonu:no') {
      await ctx.answerCbQuery('Vamos buscar novamente');
      state.onu = null;
      state.olt = null;
      await askSerial(ctx, state);
      return;
    }

    await ctx.answerCbQuery('ONU confirmada');
    await askBoxLocation(ctx, state, ixc);
  });

  bot.action(/^swapoldonu:/, async (ctx) => {
    const state = getSession(ctx);
    const oldFiber = await selectByCallback(ctx, 'swapoldonu', 'swap_oldonu_choose', 'oldFiber', 'login_lookup', (selected) =>
      `${formatAuthorizedOnu(selected)}\n\nValidando PPPoE...`
    );
    if (!oldFiber) return;
    await askLoginForContract(ctx, state, ixc);
  });

  bot.action(/^titularoldonu:/, async (ctx) => {
    const state = getSession(ctx);
    const oldFiber = await selectByCallback(ctx, 'titularoldonu', 'titularoldonu_choose', 'oldFiber', 'client', (selected) =>
      `${formatAuthorizedOnu(selected)}\n\nEnvie o ID do novo cliente.`
    );
    if (!oldFiber) return;
  });

  bot.action(/^oldfiber:delete$/, async (ctx) => {
    const state = getSession(ctx);
    if (!state.oldFiber?.id) {
      await answerBusyOrExpired(ctx, state);
      await ctx.reply('Etapa expirada. Envie /provisionar.');
      return;
    }
    if (!claimProcessingStep(state, 'oldfiber_confirm', 'oldfiber_removing')) {
      await answerBusyOrExpired(ctx, state);
      return;
    }

    await ctx.answerCbQuery('Removendo cadastro antigo');
    await ctx.reply('Removendo o cadastro antigo da ONU. Aguarde a confirmacao antes de tentar novamente.');
    await ixc.removeAuthorizedOnu(state.oldFiber.id);
    logger.log(`Cadastro de fibra antigo ${state.oldFiber.id} removido na mudanca de endereco.`);

    const pending = await ixc.findPendingOnusBySerialSuffix(state.serialSuffix);

    state.previousFiber = state.oldFiber;
    state.oldFiber = null;
    state.pendingAfterOldFiberRemoval = [];
    await continueWithPendingOnus(ctx, state, ixc, pending);
  });

  bot.action(/^swapoldfiber:delete$/, async (ctx) => {
    const state = getSession(ctx);
    if (!state.oldFiber?.id) {
      await answerBusyOrExpired(ctx, state);
      await ctx.reply('Etapa expirada. Envie /provisionar.');
      return;
    }
    if (!claimProcessingStep(state, 'swap_oldfiber_confirm', 'swap_oldfiber_removing')) {
      await answerBusyOrExpired(ctx, state);
      return;
    }

    const oldFiber = await ixc.read('radpop_radio_cliente_fibra', state.oldFiber.id);
    if (!oldFiber || ['id_caixa_ftth', 'porta_ftth', 'id_login', 'id_transmissor', 'id_perfil', 'mac'].some(key => String(oldFiber[key] || '') !== String(state.oldFiber[key] || ''))) {
      state.step = 'swap_lookup_blocked';
      await ctx.reply('O cadastro antigo mudou durante a troca. Nada foi removido. Reinicie a troca para conferir os dados atuais.');
      return;
    }
    const sgaBox = isSgaOnu(state) ? await loadSgaDefaultBox(ixc) : null;
    if (!sgaBox && !hasSwapBoxAndPort(oldFiber)) {
      state.step = 'swap_lookup_blocked';
      await ctx.answerCbQuery('Dados antigos incompletos');
      await ctx.reply(
        missingSwapLocationMessage
      );
      return;
    }

    const box = sgaBox || await ixc.read('rad_caixa_ftth', oldFiber.id_caixa_ftth);
    if (!sgaBox && (!box || box.status !== 'A' || !isAllowedProvisionBox(box, state.onu?.id_olt || state.olt?.id) || String(oldFiber.id_transmissor) !== String(state.onu?.id_olt || state.olt?.id))) {
      state.step = 'swap_lookup_blocked';
      await ctx.reply('A caixa antiga nao pode ser reutilizada nesta OLT ou esta fora dos projetos permitidos. A troca foi interrompida sem remover a ONU. Acione o NOC; nao e necessario escolher outra caixa nesta troca.');
      return;
    }
    logger.log(JSON.stringify({ event: 'swap_preserve_box', at: new Date().toISOString(), contractId: state.contract.id, fiberId: oldFiber.id, boxId: box.id, port: sgaBox ? '0' : oldFiber.porta_ftth }));
    // Revalidar o perfil antes de remover: pode ter sido editado por outro operador.
    try {
      const resolved = await resolveProvisionProfiles(ixc, { oltId: state.onu?.id_olt || state.olt?.id, oldFiber: isNewOnuReplacement(state) ? undefined : oldFiber, mode: profileMode(state.profile) });
      if (!resolved.profile) throw Error('Escolha o tipo de equipamento antes de remover a ONU antiga.');
      state.profile = resolved.profile;
    } catch (error) {
      state.step = 'profile_blocked';
      await ctx.reply(`${error.message} Nada foi removido. Envie /cancelar para reiniciar.`);
      return;
    }
    await ctx.answerCbQuery('Removendo equipamento antigo');
    await ctx.reply('Removendo o equipamento antigo. Aguarde a confirmacao antes de tentar novamente.');
    state.previousFiber = oldFiber;
    await ixc.removeAuthorizedOnu(oldFiber.id);

    if (sgaBox) {
      state.oldFiber = null;
      await clearLoginMacWithWarning(ctx, state, ixc);
      await selectSgaDefaultBox(ctx, state, ixc, sgaBox);
      return;
    }

    state.box = box || {
      id: oldFiber.id_caixa_ftth,
      descricao: 'Caixa sem nome',
      capacidade: '',
    };
    state.dropPort = String(oldFiber.porta_ftth || '');
    state.oldFiber = null;

    logger.log(`Equipamento antigo ${oldFiber.id} removido na troca de equipamento.`);
    await clearLoginMacWithWarning(ctx, state, ixc);
    await askProfile(ctx, state, ixc);
  });

  bot.action(/^pppoe:retry$/, async (ctx) => {
    const state = getSession(ctx);
    if (state.step !== 'pppoe_blocked' || !state.client?.id || !state.login?.id) {
      await ctx.answerCbQuery('Etapa expirada');
      return;
    }

    await ctx.answerCbQuery('Verificando PPPoE');
    const [client, login] = await Promise.all([
      ixc.findClient(state.client.id),
      ixc.read('radusuarios', state.login.id),
    ]);
    if (client) state.client = { ...state.client, ...client };
    if (login) state.login = { ...state.login, ...login };
    await validateAndContinuePppoe(ctx, state, ixc);
  });

  bot.action(/^titularity:transfer$/, async (ctx) => {
    const state = getSession(ctx);
    if (!state.oldFiber?.id || !state.contract?.id || !state.login?.id) {
      await answerBusyOrExpired(ctx, state);
      return;
    }
    if (!claimProcessingStep(state, 'titularity_confirm', 'titularity_processing')) {
      await answerBusyOrExpired(ctx, state);
      return;
    }

    await ctx.answerCbQuery('Transferindo titularidade. Aguarde.');
    await ctx.reply('Troca de titularidade em andamento. Aguarde a confirmacao; nao clique novamente.');
    try {
      await finishTitularityTransfer(ctx, state, ixc, config);
    } catch (error) {
      state.step = 'titularity_failed';
      logger.error('Troca de titularidade nao concluida:', error?.code || '', error?.message || error);
      await ctx.reply('Nao consegui confirmar a troca de titularidade. Algumas etapas podem ter sido gravadas no IXC. Acione o NOC para conferir antes de tentar novamente.');
    }
  });

  bot.action(/^box:/, async (ctx) => {
    const state = getSession(ctx);
    const box = await selectByCallback(ctx, 'box', 'box_choose', 'box', 'port_lookup', (selected) =>
      `Caixa escolhida: ${short(selected.descricao)}${Number.isFinite(selected.distanceMeters) ? ` (${selected.distanceMeters}m)` : ''}`
    );
    if (!box) return;
    await askFreePortChoice(ctx, state, ixc);
  });

  bot.action(/^port:/, async (ctx) => {
    const state = getSession(ctx);
    const port = currentMenuCallbackValue(
      state,
      'port',
      'port_choose',
      ctx.callbackQuery.data
    );

    if (
      port === null ||
      !state.freePorts.includes(port)
    ) {
      await ctx.answerCbQuery('Porta indisponivel ou etapa expirada');
      await ctx.reply('Porta indisponivel. Envie /provisionar.');
      return;
    }

    state.dropPort = String(port);
    clearMenuChoices(state);
    await ctx.answerCbQuery(`Porta ${port} selecionada`);
    await continueAfterBoxSelection(ctx, state, ixc);
  });

  bot.action(/^contract:/, async (ctx) => {
    const state = getSession(ctx);
    const contract = await selectByCallback(ctx, 'contract', 'contract_choose', 'contract', 'login_lookup', (selected) =>
      `${formatContract(selected, state.client)}\n\nBuscando PPPoE...`
    );
    if (!contract) return;
    await continueAfterContractSelection(ctx, state);
  });

  bot.action(/^login:/, async (ctx) => {
    const login = await selectByCallback(ctx, 'login', 'login_choose', 'login', 'profile_lookup', (selected) =>
      getSession(ctx).serviceType === 'titularidade'
        ? `Login escolhido: ${formatLogin(selected)}\n\nVou preparar a transferencia de titularidade...`
        : `Login escolhido: ${formatLogin(selected)}\n\nVou listar os scripts da OLT...`
    );
    if (!login) return;
    const state = getSession(ctx);
    await validateAndContinuePppoe(ctx, state, ixc);
  });

  bot.action(/^profile:/, async (ctx) => {
    const profile = await selectByCallback(ctx, 'profile', 'profile_choose', 'profile', 'confirm', (selected) =>
      `Tipo escolhido: ${profileModeLabel(selected)}`
    );
    if (!profile) return;
    const state = getSession(ctx);
    await finishProfileChoice(ctx, state, ixc);
  });

  bot.action(/^confirm:/, async (ctx) => {
    const state = getSession(ctx);
    const action = ctx.callbackQuery.data;
    const accepted = action === 'confirm:yes' || action === 'confirm:retry';
    const expectedStep = action === 'confirm:retry' ? 'retry' : 'confirm';

    if (processingSteps.has(state.step)) {
      await ctx.answerCbQuery('Processo em andamento. Aguarde.');
      return;
    }

    if (accepted && state.step !== expectedStep) {
      await ctx.answerCbQuery('Esta tentativa ja expirou');
      return;
    }

    if (accepted) state.step = 'provisioning';

    await ctx.answerCbQuery(
      action === 'confirm:retry' ? 'Tentando novamente' : accepted ? 'Confirmado' : 'Cancelado'
    );

    if (!accepted) {
      resetSession(ctx);
      await ctx.reply('Cancelado. Envie /provisionar para iniciar.');
      return;
    }

    const payload = buildProvisionPayload(state);
    if (config.dryRun) {
      resetSession(ctx);
      await ctx.reply(
        `DRY_RUN ativo: nada foi gravado no IXC.\n\nPayload que seria enviado:\n${JSON.stringify(payload.clienteFibra, null, 2)}`
      );
      return;
    }

    await ctx.reply('Provisionamento em andamento. Aguarde a confirmacao; nao clique novamente.');
    try {
      const latest = await resolveProvisionProfiles(ixc, {
        oltId: state.onu?.id_olt || state.olt?.id,
        oldFiber: isNewOnuReplacement(state) ? undefined : state.oldFiber || state.previousFiber,
        mode: profileMode(state.profile),
      });
      if (!latest.profile || String(latest.profile.id) !== String(state.profile.id) ||
          String(latest.profile.comando || latest.profile.comandos) !== String(state.profile.comando || state.profile.comandos)) {
        throw Error('Script alterado durante a confirmacao. Reinicie a consulta para conferir o perfil atual.');
      }
      if (state.serviceType === 'mudanca' && state.moveSwapOnu !== undefined) {
        await validateMoveDestination(state, ixc, payload, { onRetry: () => ctx.reply('A ONU nao apareceu na confirmacao do IXC. Aguardando 5 segundos para consultar novamente; nada foi removido.') });
        state.moveRemovalStarted = true;
        await ixc.removeAuthorizedOnu(state.oldFiber.id);
        state.moveOldRemoved = true;
        await clearLoginMacWithWarning(ctx, state, ixc);
      }
      await activateContractWithWarning(ctx, state, ixc);
      const result = await ixc.provisionOnu(payload, {
        onProgress: phase => ctx.reply(phase === 'authorize_pending'
          ? 'Autorizando a ONU no IXC. Esta etapa pode levar ate 3 minutos. Aguarde; nao clique novamente.'
          : 'Aplicando a configuracao da ONU na OLT. Esta etapa pode levar ate 3 minutos. Aguarde a confirmacao.'),
      });
      state.provisionApplied = true;
      await ctx.reply(
        buildProvisionSuccessMessage(state, result.provisionedOnu),
        credentialsCopyKeyboard(state.login?.login, state.login?.senha)
      );
      if (config.ixc.os.enabled) {
        try {
          const osResult = await ixc.createAndCloseProvisioningOs({
            client: state.client,
            contract: state.contract,
            login: state.login,
            fiberId: result.provisionedOnu?.id,
            signal: null,
            box: state.box?.descricao || state.box?.id,
            port: state.dropPort,
            serial: result.provisionedOnu?.mac || state.onu?.mac || state.onu?.Chassi,
            address: contractAddress(state.contract, state.client),
            serviceDescription: state.serviceType === 'mudanca' ? (state.moveSwapOnu ? 'Mudanca de endereco com troca de ONU' : 'Mudanca de endereco') : undefined,
          });
          if (osResult) logger.log(`OS ${osResult.serviceOrder.id} finalizada para a fibra ${result.provisionedOnu?.id}.`);
        } catch (osError) {
          logger.error(
            'ONU provisionada, mas a OS nao foi concluida:',
            osError?.code || '',
            osError?.message || osError
          );
        }
      }
      if (state.contractActivationWarning) {
        await ctx.reply(`Aviso: confira a ativacao. ${state.contractActivationWarning}`);
      }
      if (state.macCleanupWarning) {
        await ctx.reply(`Aviso: confira a limpeza do MAC. ${state.macCleanupWarning}`);
      }
      state.provisionedOnu = result.provisionedOnu;
      state.step = 'provisioned_signal_ready';
      await ctx.reply(
        'Quando a OLT e o IXC terminarem de sincronizar, clique abaixo para conferir o sinal.',
        provisionedSignalKeyboard()
      );
    } catch (error) {
      logger.error(
        'Provisionamento nao concluido:',
        error?.code || '',
        error?.message || error
      );
      logger.log(JSON.stringify({ event: 'flow_operation_error', at: new Date().toISOString(), step: state.step, service: state.serviceType, errorCode: classifyFlowError(error) }));
      if (await reportUncertainProvision(ctx, state, error)) return;
      state.step = 'retry';
      const reason = String(error?.message || 'Falha ao consultar o IXC.')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 350);
      const guidance = error?.code === 'ONU_TARGET_TIMEOUT'
        ? 'Use Tentar novamente. Se a OLT continuar sem responder, acione o NOC.'
        : 'Apos o NOC corrigir, tente novamente.';
      await ctx.reply(
        `Nao consegui provisionar.\n${reason}\n\n${guidance}`,
        retryProvisionKeyboard()
      );
    }
  });

  bot.on('location', async (ctx) => {
    const state = getSession(ctx);
    if (state.step === 'identify_box_location') {
      await ctx.reply('Buscando caixas proximas...');
      const boxes = await ixc.findBoxesNearLocation(ctx.message.location, { radiusMeters: 300, limit: 10, identificationOnly: true });
      await ctx.reply(formatBoxIdentification(boxes), locationKeyboard());
      return;
    }
    const isSignalLookup = state.step === 'signal_box_location';
    if (state.step !== 'box_location' && !isSignalLookup) {
      await ctx.reply('Nao estou escolhendo caixa agora. Use o menu para comecar.');
      return;
    }

    await ctx.reply('Buscando caixas proximas...', {
      reply_markup: { remove_keyboard: true },
    });

    const boxes = await ixc.findBoxesNearLocation(ctx.message.location, {
      radiusMeters: 300,
      limit: 10,
    });

    if (!boxes.length) {
      await ctx.reply(
        isSignalLookup
          ? 'Nao achei caixa em ate 300m. Envie uma localizacao mais perto da CTO.'
          : String(state.olt?.id || state.onu?.id_olt) === '1056'
            ? 'As caixas de Varjao estao sem coordenadas. Digite somente o numero da caixa. Exemplo: 1 para VRJ - 01-01.'
            : 'Nao achei caixa com coordenadas em ate 300m. Digite o nome da caixa ou envie outra localizacao.'
      );
      return;
    }

    const menuToken = setMenuChoices(
      state,
      boxes,
      isSignalLookup ? 'signal_box_choose' : 'box_choose'
    );
    await ctx.reply(
      'Escolha a caixa:',
      rowsKeyboard(
        isSignalLookup ? 'signalbox' : 'box',
        boxes,
        (box) => formatNearbyBoxLabel(box),
        menuToken
      )
    );
  });

  bot.on('text', async (ctx) => {
    const state = getSession(ctx);
    const text = ctx.message.text.trim();

    if (state.step === 'repro_client_id') {
      if (!/^\d+$/.test(text)) { await ctx.reply('Envie apenas o ID numerico do cliente.'); return; }
      state.step = 'repro_client_loading';
      try {
        const client = await ixc.findClient(text);
        if (!client) { state.step = 'repro_client_id'; await ctx.reply('Cliente nao encontrado. Confira o ID.'); return; }
        state.client = client;
        const contracts = filterContractsForService(await ixc.findContractsByClient(client.id), 'signal').filter(c => String(c.id_cliente) === String(client.id));
        if (!contracts.length) { state.step = 'repro_client_id'; await ctx.reply('Cliente sem contratos ativos.'); return; }
        await enrichCityNames(ixc, [client, ...contracts]);
        const token = setMenuChoices(state, contracts, 'repro_contract_choose');
        await ctx.reply(`Cliente: ${client.razao}\nEscolha o contrato pelo endereco:`);
        await sendContractOptions(ctx, contracts, client, 'reprocontract', token);
      } catch { state.step = 'repro_client_id'; await ctx.reply('Nao consegui consultar o cliente e contratos. Tente novamente.'); }
      return;
    }

    if (state.step === 'mac_client_id') {
      if (!/^\d+$/.test(text)) { await ctx.reply('Envie apenas o ID numerico do cliente.'); return; }
      state.step = 'mac_client_loading';
      try {
        const client = await ixc.findClient(text);
        if (!client) { state.step = 'mac_client_id'; await ctx.reply('Cliente nao encontrado. Confira o ID.'); return; }
        state.client = client;
        const contracts = filterContractsForService(await ixc.findContractsByClient(client.id), 'signal')
          .filter(c => String(c.id_cliente) === String(client.id));
        if (!contracts.length) { state.step = 'mac_client_id'; await ctx.reply('Cliente sem contratos ativos. Nenhum MAC foi alterado.'); return; }
        const token = setMenuChoices(state, contracts, 'mac_contract_choose');
        await ctx.reply(`Cliente: ${client.razao}\nEscolha o contrato para limpar o MAC pelo endereco:`);
        await sendContractOptions(ctx, contracts, client, 'maccontract', token);
      } catch {
        state.step = 'mac_client_id';
        await ctx.reply('Nao consegui consultar cliente e contratos no IXC. Nenhum MAC foi alterado. Tente novamente.');
      }
      return;
    }

    if (state.step === 'service') {
      await askProvisionStart(ctx);
      return;
    }

    if (state.step === 'contract_choose') {
      const contract = selectContractByNumber(state, text);
      if (!contract) {
        await ctx.reply(`Escolha um contrato de 1 a ${Math.min(state.matches.length, 10)} pelos botoes ou digite o numero.`);
        return;
      }
      await ctx.reply(`${formatContract(contract, state.client)}\n\nBuscando PPPoE...`);
      await continueAfterContractSelection(ctx, state);
      return;
    }

    if (state.step === 'signal_client_id') {
      if (!/^\d+$/.test(text)) {
        await ctx.reply('Envie apenas o ID do cliente.');
        return;
      }

      await ctx.reply('Buscando cliente e contratos...');
      const client = await ixc.findClient(text);
      if (!client) {
        await ctx.reply('Cliente nao encontrado.');
        return;
      }

      state.client = client;
      const contracts = filterContractsForService(
        await ixc.findContractsByClient(text),
        'signal'
      );
      if (!contracts.length) {
        resetSession(ctx);
        await ctx.reply(
          `${short(client.razao)}\nNao possui contratos ativos.`,
          signalResultKeyboard()
        );
        return;
      }

      await enrichCityNames(ixc, [client, ...contracts]);
      if (contracts.length === 1) {
        state.contract = contracts[0];
        await showClientContractSignal(ctx, state, ixc);
        return;
      }

      const menuToken = setMenuChoices(state, contracts, 'signal_contract_choose');
      await ctx.reply(`Cliente: ${short(client.razao)}\nEscolha o contrato pelo endereco:`);
      await sendContractOptions(ctx, contracts, client, 'signalcontract', menuToken);
      return;
    }

    if (state.step === 'signal_box_location' || state.step === 'identify_box_location') {
      await ctx.reply('Use o botao para enviar a localizacao.');
      return;
    }

    if (state.step === 'serial') {
      const serial = normalizeSerialFragment(text);
      if (!serial) {
        await ctx.reply('Digite no minimo 4 caracteres do serial, usando somente letras e numeros.');
        return;
      }

      await ctx.reply(
        state.serviceType === 'titularidade'
          ? 'Buscando ONU cadastrada...'
          : state.serviceType === 'mudanca'
            ? 'Verificando cadastro da ONU...'
          : 'Consultando as ONUs em todas as OLTs. Aguarde a conclusao antes de enviar novamente.'
      );
      state.serialSuffix = serial;

      if (state.serviceType === 'titularidade') {
        const authorizedOnus = await withBoxNames(
          ixc,
          await ixc.findAuthorizedOnusBySerialSuffix(serial)
        );
        if (!authorizedOnus.length) {
          await ctx.reply('Nao achei ONU cadastrada com esse serial.');
          return;
        }

        const menuToken = setMenuChoices(state, authorizedOnus, 'titularoldonu_choose');
        await ctx.reply(
          `ONUs cadastradas encontradas: ${authorizedOnus.length}\nEscolha pelo serial completo:`,
          rowsKeyboard(
            'titularoldonu',
            authorizedOnus,
            (onu) => `${onu.mac || 'sem serial'} - contrato ${onu.id_contrato || '-'} - ID ${onu.id}`,
            menuToken
          )
        );
        return;
      }

      if (state.serviceType === 'mudanca' && state.moveSwapOnu === undefined) {
        const authorizedOnus = await withBoxNames(
          ixc,
          await ixc.findAuthorizedOnusBySerialSuffix(serial)
        );
        if (authorizedOnus.length) {
          const menuToken = setMenuChoices(state, authorizedOnus, 'oldonu_choose');
          await ctx.reply(
            `Cadastros antigos encontrados: ${authorizedOnus.length}\nEscolha pelo serial completo:`,
            rowsKeyboard(
              'oldonu',
              authorizedOnus,
              (onu) => `${onu.mac || 'sem serial'} - contrato ${onu.id_contrato || '-'} - ID ${onu.id}`,
              menuToken
            )
          );
          return;
        }
      }

      const onus = await ixc.findPendingOnusBySerialSuffix(serial);
      if (state.serviceType === 'mudanca' && state.moveSwapOnu === false && onus.some(o => String(o.mac || o.Chassi).toUpperCase() !== String(state.oldFiber?.mac).toUpperCase())) {
        await ctx.reply('Esta mudanca deve usar a ONU atual do cliente. Reinicie e escolha Sim se houver troca de equipamento.');
        return;
      }
      if (state.serviceType === 'mudanca' && state.moveSwapOnu && onus.some(o => String(o.mac || o.Chassi).toUpperCase() === String(state.oldFiber?.mac).toUpperCase())) {
        await ctx.reply('Informe o serial da NOVA ONU, diferente do equipamento antigo.');
        return;
      }

      if (!onus.length) {
        await ctx.reply('Nao achei ONU pendente com esse serial.');
        return;
      }

      await continueWithPendingOnus(ctx, state, ixc, onus);
      return;
    }

    if (state.step === 'box' || state.step === 'box_location') {
      await ctx.reply('Buscando caixa...');
      const oltId = state.olt?.id || state.onu?.id_olt;
      const boxes = await ixc.findBoxes(text, oltId);
      if (!boxes.length) {
        await ctx.reply(String(oltId) === '1056'
          ? 'Nao encontrei essa caixa de Varjao no Projeto importacao. Confira e envie somente o numero da caixa.'
          : 'Caixa nao encontrada. Envie o nome.');
        return;
      }

      const token = setMenuChoices(state, boxes, 'box_choose');
      await ctx.reply('Confirme a caixa pelo nome:', rowsKeyboard('box', boxes,
        (box) => box.descricao || box.nome || 'Caixa sem nome', token));
      return;
    }

    if (state.step === 'port_choose') {
      await ctx.reply('Escolha a porta pelo menu.');
      return;
    }

    if (state.step === 'client') {
      if (!/^\d+$/.test(text)) {
        await ctx.reply('Envie apenas o ID do cliente.');
        return;
      }

      await ctx.reply('Buscando cliente...');
      const client = await ixc.findClient(text);
      if (!client) {
        await ctx.reply('Cliente nao encontrado.');
        return;
      }

      state.client = client;
      const contracts = filterContractsForService(
        await ixc.findContractsByClient(text),
        state.serviceType
      );
      if (!contracts.length) {
        await ctx.reply(
          state.serviceType === 'instalacao'
            ? `${short(client.razao)}\nSem contratos em pre-ativacao.`
            : `${short(client.razao)}\nSem contratos ativos ou em pre-ativacao.`
        );
        return;
      }

      await enrichCityNames(ixc, [client, ...contracts]);
      await askContractChoice(ctx, state, contracts, client);

      if (state.contract) {
        if (state.serviceType === 'troca' && !isRouterReplacement(state)) {
          await handleSwapAfterContractChoice(ctx, state, ixc);
          return;
        }
        await askLoginForContract(ctx, state, ixc);
      }
      return;
    }

    if (state.step === 'login_id') {
      if (!/^\d+$/.test(text)) {
        await ctx.reply('Envie apenas o ID do PPPoE.');
        return;
      }
      const login = await ixc.read('radusuarios', text);
      if (!login) {
        await ctx.reply('Login nao encontrado.');
        return;
      }
      state.login = login;
      await ctx.reply(`PPPoE: ${formatLogin(login)}`);
      await validateAndContinuePppoe(ctx, state, ixc);
      return;
    }

    if (state.step === 'profile_choose') {
      const requestedMode = text
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
      const mode = ['integrada', 'integrado'].includes(requestedMode)
        ? 'integrada'
        : requestedMode === 'bridge'
          ? 'bridge'
          : null;
      const profile = state.matches.find((item) => profileMode(item) === mode);
      if (!profile) {
        await ctx.reply('Escolha Integrada ou Bridge pelos botoes.');
        return;
      }

      state.profile = profile;
      clearMenuChoices(state);
      state.step = 'confirm';
      await ctx.reply(`Tipo escolhido: ${profileModeLabel(profile)}`);
      await finishProfileChoice(ctx, state, ixc);
      return;
    }

    await ctx.reply(mustChooseMessage);
  });
};

const finishProfileChoice = async (ctx, state, ixc) => {
  if (state.profileBeforeSwap) {
    state.profileBeforeSwap = false;
    await askSwapOldFiberRemoval(ctx, state);
    return;
  }
  if (state.serviceType === 'titularidade') {
    await askTitularityTransfer(ctx, state, ixc);
    return;
  }
  state.step = 'confirm';
  await ctx.reply(buildSummary(state), confirmKeyboard());
};

const isNewOnuReplacement = state =>
  (state.serviceType === 'troca' && !isRouterReplacement(state)) ||
  (state.serviceType === 'mudanca' && state.moveSwapOnu === true);

export const askProfile = async (ctx, state, ixc) => {
  await loadOlt(state, ixc);
  try {
    let oldFiber = state.oldFiber || state.previousFiber;
    if (!oldFiber && state.login?.id) {
      const fibers = (await ixc.findFiberClientsByLogin(state.login.id)).filter(f => String(f.id_login) === String(state.login.id) && String(f.id_contrato) === String(state.contract.id));
      if (fibers.length > 1) throw Error('Mais de um cadastro de fibra neste login. Confirme com o NOC.');
      oldFiber = fibers[0];
    }
    if (oldFiber) state.previousFiber = oldFiber;
    const resolved = await resolveProvisionProfiles(ixc, {
      oltId: state.onu?.id_olt || state.olt?.id || oldFiber?.id_transmissor,
      oldFiber: isNewOnuReplacement(state) ? undefined : oldFiber,
      mode: state.previousFiber ? profileMode(state.profile) : undefined,
    });
    if (resolved.profile) {
      state.profile = resolved.profile;
      clearMenuChoices(state);
      const origin = !isNewOnuReplacement(state) && Number(oldFiber?.id_perfil) > 0 ? 'Tipo identificado pelo script anterior' : 'Tipo escolhido';
      await ctx.reply(`${origin}: ${profileModeLabel(resolved.profile)}. Script da OLT: ${resolved.profile.nome}.`);
      await finishProfileChoice(ctx, state, ixc);
      return;
    }
    const menuToken = setMenuChoices(state, resolved.choices, 'profile_choose');
    await ctx.reply(isNewOnuReplacement(state)
      ? 'A NOVA ONU e Integrada ou Bridge? Escolha o tipo do NOVO equipamento.'
      : 'Sem script anterior no cadastro. A ONU e integrada ou bridge?',
      rowsKeyboard('profile', resolved.choices, profileModeLabel, menuToken));
  } catch (error) {
    state.step = 'profile_blocked';
    await ctx.reply(`${error.message} Envie /cancelar para reiniciar.`);
  }
};
