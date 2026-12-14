import test from 'node:test';
import assert from 'node:assert/strict';
import { contractAddress, contractButtonLabel } from '../src/format.js';
import { sendContractOptions, askSwapOldFiberRemoval, hasSwapBoxAndPort, buildProvisionPayload } from '../src/flow.js';
import { reprovisionExisting } from '../src/reprovision.js';
import { createWebFlow } from '../src/webFlow.js';
import { normalizePendingOnu } from '../src/ixcClient.js';

test('fila IXC usa SLOT e preserva PON zero sem confundir com chassi', () => {
  const id = Buffer.from('a:5:{s:2:"ID";s:1:"3";s:4:"SLOT";s:1:"1";s:3:"PON";s:1:"0";s:5:"PONID";s:5:"0/1/0";s:3:"MAC";s:16:"485754439E8AD4B4";}').toString('base64');
  const onu = normalizePendingOnu({ id, cell: ['OLT3', '2', '0', '1', '0', 'HG', '485754439E8AD4B4'] });
  assert.equal(onu.slotno, '1'); assert.equal(onu.ponno, '0'); assert.equal(onu.ponid, '0/1/0');
  assert.equal(onu.modelo, 'HG');
  const fh = normalizePendingOnu({ id: '', cell: ['FiberHome', '2', '1', '7', '12', 'HG260', 'FHTT1234'] });
  assert.equal(fh.slotno, '7'); assert.equal(fh.ponno, '12'); assert.equal(fh.mac, 'FHTT1234');
  const legacy = normalizePendingOnu({ id: '', cell: ['FiberHome', '1', '15', '4', 'HG260', 'FHTT1234'] });
  assert.equal(legacy.slotno, '15'); assert.equal(legacy.ponno, '4');
});
import { validateMoveDestination, buildSerialRequestMessage, findMoveOldFiber } from '../src/flow.js';
import { logger } from '../src/logger.js';

test('mudanca encontra fibra pelo login confirmado quando contrato da fibra esta vazio', async () => {
  const state = { login: { id: '30' }, contract: { id: '20' }, client: { id: '10' } };
  let rows, login = { id: '30', id_contrato: '20', id_cliente: '10' };
  const ixc = { read: async () => login, findFiberClientsByLogin: async () => rows };
  for (const id_contrato of ['0', '', undefined, '20']) {
    rows = [{ id: '40', id_login: '30', id_contrato }];
    assert.equal((await findMoveOldFiber(state, ixc)).id, '40');
  }
  for (const [records, code] of [
    [[], 'MOVE_FIBER_MISSING'],
    [[{ id_login: '30', id_contrato: '0' }, { id_login: '30', id_contrato: '20' }], 'MOVE_FIBER_AMBIGUOUS'],
    [[{ id_login: '30', id_contrato: '999' }], 'MOVE_FIBER_CONFLICT'],
    [[{ id_login: '99', id_contrato: '20' }], 'MOVE_FIBER_CONFLICT'],
  ]) { rows = records; await assert.rejects(findMoveOldFiber(state, ixc), e => e.code === code); }
  for (const change of [{ id_cliente: '99' }, { id_contrato: '99' }, { id: '99' }]) {
    login = { id: '30', id_contrato: '20', id_cliente: '10', ...change };
    await assert.rejects(findMoveOldFiber(state, ixc), e => e.code === 'MOVE_LOGIN_MISMATCH');
  }
});

test('mudanca pergunta sobre ONU e segue para cliente em ambas as escolhas', async () => {
  const originalLog = logger.log, logs = [];
  logger.log = value => logs.push(typeof value === 'string' ? JSON.parse(value) : value);
  try {
  for (const choice of ['yes', 'no']) {
    const flow = createWebFlow({}, { dryRun: true });
    const session = flow.create();
    try {
      await flow.dispatch(session, { callback: 'service:mudanca' });
      assert.match(session.messages.at(-1).text, /vai mudar tambem o equipamento/);
      assert.equal(session.messages.at(-1).keyboard.inline_keyboard[0].length, 2);
      await flow.dispatch(session, { callback: `moveequipment:${choice}` });
      assert.match(session.messages.at(-1).text, /ID do cliente/);
      assert.equal(logs.at(-1).swapEquipment, choice === 'yes' ? 'Sim' : 'Nao');
    } finally { flow.dispose(session); }
  }
  assert.match(buildSerialRequestMessage({ serviceType: 'mudanca', moveSwapOnu: true }), /NOVO EQUIPAMENTO/);
  } finally { logger.log = originalLog; }
});

test('mudanca bloqueia antes da remocao se vinculo mudou ou tentativa ja removeu ONU', async () => {
  await assert.rejects(validateMoveDestination({ moveOldRemoved: true }, {}, {}), /remocao.*ja foi iniciada/);
  await assert.rejects(validateMoveDestination({ moveRemovalStarted: true }, {}, {}), /remocao.*ja foi iniciada/);
  const old = { id: '1', id_login: '2', id_contrato: '3', mac: 'OLD' };
  await assert.rejects(validateMoveDestination({ oldFiber: old, login: { id: '2' }, contract: { id: '3' } }, { read: async () => ({ ...old, mac: 'CHANGED' }) }, {}), /Cadastro antigo mudou/);
});

test('mudanca revalida serial, slot e PON somente na OLT de destino antes da remocao', async () => {
  const old = { id: '40', id_login: '30', id_contrato: '20', mac: 'OLD', id_transmissor: '1', id_caixa_ftth: '2', porta_ftth: '3' };
  const state = {
    oldFiber: old, login: { id: '30' }, contract: { id: '20' }, client: { id: '10' }, box: { id: '4' }, dropPort: '5',
    onu: { id: 'pending', id_olt: '1', mac: 'HWTC54B5', slotno: '2', ponno: '0' },
  };
  let prepared = 0, result = [{ ...state.onu }];
  const ixc = {
    read: async table => ({
      radpop_radio_cliente_fibra: old,
      radusuarios: { id_contrato: '20', id_cliente: '10' },
      rad_caixa_ftth: { id: '4', status: 'A', id_projeto: '1' },
    })[table],
    findFreeBoxPorts: async () => ['5'],
    findPendingOnusBySerialSuffix: async (serial, options) => {
      assert.equal(serial, 'HWTC54B5'); assert.deepEqual(options, { oltId: '1' });
      return result;
    },
    prepareProvisionPayload: async () => { prepared++; },
    ensureOnuAuthorizationApiAvailable: async () => {},
  };
  await validateMoveDestination(state, ixc, {});
  assert.equal(prepared, 1);
  // Mesmo vinculo via login aceito na busca tambem deve passar antes da remocao.
  old.id_contrato = '0';
  await validateMoveDestination(state, ixc, {});
  assert.equal(prepared, 2);
  for (const change of [{ id_olt: '5' }, { mac: 'OTHER' }, { slotno: '3' }, { ponno: '1' }]) {
    result = [{ ...state.onu, ...change }];
    await assert.rejects(validateMoveDestination(state, ixc, {}), /Nada foi removido/);
  }
  let reads = 0, waits = 0, notices = 0;
  const fresh = { ...state.onu, id: 'renewed-pending-token' };
  ixc.findPendingOnusBySerialSuffix = async () => ++reads < 3 ? [] : [fresh];
  const payload = {};
  await validateMoveDestination(state, ixc, payload, {
    waitFn: async ms => { assert.equal(ms, 5000); waits++; },
    onRetry: async () => { notices++; },
  });
  assert.equal(reads, 3); assert.equal(waits, 2); assert.equal(notices, 2);
  assert.equal(payload.pendingOnuId, fresh.id);
  assert.equal(state.onu.id, fresh.id);
  assert.equal(prepared, 3);
  reads = 0;
  ixc.findPendingOnusBySerialSuffix = async () => { reads++; return []; };
  await assert.rejects(validateMoveDestination(state, ixc, {}, { waitFn: async () => {} }), /apos 3 consultas.*Nada foi removido/);
  assert.equal(reads, 3); assert.equal(prepared, 3);
  ixc.findPendingOnusBySerialSuffix = async () => [fresh, { ...fresh, id: 'duplicate' }];
  await assert.rejects(validateMoveDestination(state, ixc, {}), /ambigua/);
  ixc.findPendingOnusBySerialSuffix = async () => { throw Object.assign(Error('Destino sem resposta'), { code: 'ONU_TARGET_TIMEOUT' }); };
  await assert.rejects(validateMoveDestination(state, ixc, {}), e => e.code === 'ONU_TARGET_TIMEOUT');
  assert.equal(prepared, 3);
});

const reproFixture = () => {
  const client = { id: '10' }, contract = { id: '20', id_cliente: '10', status: 'A', endereco: 'Rua Teste', numero: '77' }, login = { id: '30', id_cliente: '10', id_contrato: '20', login: 'teste' };
  const profile = { id: '94', nome: 'ONU-INTEGRADA-OLT HUAWEI', comando: 'integrated commands' };
  const fiber = { id: '40', id_contrato: '20', id_login: '30', mac: 'HWTC1234', id_transmissor: '5', id_perfil: '94', comandos: profile.comando, id_caixa_ftth: '123', porta_ftth: '2' };
  const calls = [];
  const ixc = {
    read: async table => ({ cliente_contrato: contract, radusuarios: login, radpop_radio_cliente_fibra: { ...fiber }, radpop_radio_cliente_fibra_perfil: { ...profile } })[table],
    ensureOnuAuthorizationApiAvailable: async () => {},
    actionPost: async (action, data) => { calls.push([action, data.id]); return { type: 'success' }; },
    authorizeOnu: async id => { calls.push(['authorize', id]); return { type: 'success' }; },
    findClient: async () => client, findContractsByClient: async () => [contract], findPppoeLoginsByContract: async () => [login], findFiberClientsByLogin: async () => [fiber],
  };
  return { client, contract, login, fiber, ixc, calls };
};

test('reprovisiona o mesmo cadastro, preserva caixa e porta e respeita simulacao', async () => {
  const f = reproFixture();
  await reprovisionExisting(f.ixc, { ...f, dryRun: true });
  assert.equal(f.calls.length, 0);
  const result = await reprovisionExisting(f.ixc, f, { wait: async () => {} });
  assert.deepEqual(f.calls, [['botao_excluir_dispositivo_22434', '40'], ['authorize', '40']]);
  assert.equal(result.fiber.id_caixa_ftth, '123');
});
test('reprovisionamento bloqueia vinculo alterado e resposta inconclusiva', async () => {
  const f = reproFixture();
  await assert.rejects(reprovisionExisting(f.ixc, { ...f, client: { id: '99' } }), /vinculo alterado/);
  assert.equal(f.calls.length, 0);
  f.ixc.actionPost = async () => ({});
  await assert.rejects(reprovisionExisting(f.ixc, f), /nao confirmou a desprovisao/);
  assert.equal(f.calls.length, 0);
});
test('menu reprovisionar mostra endereco e cliques repetidos nao repetem operacao', async () => {
  const f = reproFixture();
  const flow = createWebFlow(f.ixc, { dryRun: false });
  const session = flow.create();
  try {
    await flow.dispatch(session, { callback: 'repro:start' });
    await flow.dispatch(session, { text: '10' });
    assert.ok(session.messages.some(m => m.text.includes('Rua Teste, 77')));
    const button = () => session.messages.at(-1).keyboard.inline_keyboard[0][0].callback_data;
    await flow.dispatch(session, { callback: button() });
    const confirm = button();
    await flow.dispatch(session, { callback: confirm });
    await flow.dispatch(session, { callback: confirm });
    assert.equal(f.calls.length, 2);
    assert.ok(session.messages.some(m => m.text.includes('IXC confirmou o reprovisionamento')));
  } finally { flow.dispose(session); }
});

test('troca sem caixa ou porta orienta NOC antes de oferecer remocao', async () => {
  for (const fiber of [{}, { id_caixa_ftth: '0', porta_ftth: '1' }, { id_caixa_ftth: '1', porta_ftth: '0' }, { id_caixa_ftth: '', porta_ftth: '' }]) {
    const state = { oldFiber: fiber, onu: { id_olt: '5' } };
    const replies = [];
    await askSwapOldFiberRemoval({ reply: async (...args) => replies.push(args) }, state);
    assert.equal(state.step, 'swap_lookup_blocked');
    assert.match(replies[0][0], /Cliente sem caixa e porta no cadastro\. Confirmar primeiro com o NOC/);
    assert.equal(replies[0].length, 1);
  }
  assert.equal(hasSwapBoxAndPort({ id_caixa_ftth: '12', porta_ftth: '1' }), true);
  assert.throws(() => buildProvisionPayload({ serviceType: 'troca', swapWithoutBox: true }), /Projeto importacao/);
});

test('endereco proprio do contrato nao e substituido pelo endereco do cliente', () => {
  const client = { endereco: 'Rua do cliente', numero: '99' };
  assert.match(contractAddress({ endereco_padrao_cliente: 'N', endereco: 'Rua da instalacao', numero: '12' }, client), /^Rua da instalacao, 12/);
  assert.match(contractAddress({ endereco_padrao_cliente: 'S' }, client), /^Rua do cliente, 99/);
  assert.match(contractAddress({ endereco_padrao_cliente: 'N' }, client), /^Rua nao informada, numero nao informado/);
});

test('botao preserva numero quando a rua precisa ser abreviada', () => {
  const text = contractButtonLabel({ id: '12345', endereco: 'Rua muito longa '.repeat(20), numero: '9876' });
  assert.ok(text.length <= 60);
  assert.ok(text.endsWith(', 9876'));
});

for (const prefix of ['contract', 'maccontract', 'signalcontract']) {
  test(`${prefix}: todas as opcoes mostram rua e numero`, async () => {
    const contracts = Array.from({ length: 12 }, (_, i) => ({ id: String(i + 100), endereco: `Rua ${i}`, numero: String(i + 200) }));
    const replies = [];
    await sendContractOptions({ reply: async (text, extra) => replies.push({ text, extra }) }, contracts, null, prefix, 'token');
    const fullText = replies.map(r => r.text).join('\n');
    const buttons = replies.at(-1).extra.reply_markup.inline_keyboard.flat();
    for (let i = 0; i < contracts.length; i++) {
      assert.ok(fullText.includes(`Rua ${i}, ${i + 200}`));
      assert.ok(buttons[i].text.includes(`Rua ${i}, ${i + 200}`));
      assert.ok(buttons[i].callback_data.startsWith(`${prefix}:`));
    }
  });
}

test('cancelar preserva cliente e contrato no log mesmo limpando a sessao', async () => {
  const f = reproFixture(), logs = [], original = logger.log;
  logger.log = value => { try { logs.push(JSON.parse(value)); } catch {} };
  const flow = createWebFlow(f.ixc, { dryRun: true }), session = flow.create();
  try {
    await flow.dispatch(session, { callback: 'repro:start' });
    await flow.dispatch(session, { text: '10' });
    await flow.dispatch(session, { callback: session.messages.at(-1).keyboard.inline_keyboard[0][0].callback_data });
    await flow.dispatch(session, { callback: 'confirm:no' });
    const last = logs.filter(l => l.event === 'flow_transition').at(-1);
    assert.equal(last.action, 'Cancelar'); assert.equal(last.clientId, '10'); assert.equal(last.contractId, '20');
    assert.equal(last.to, 'service');
    assert.ok(logs.some(l => l.event === 'flow_input' && l.action === 'Cancelar' && l.contractId === '20'));
  } finally { logger.log = original; flow.dispose(session); }
});
