import {testKit, type TestKit} from '../src/deps/testing.js';

const kit = await testKit();
export const {AcpSession, createImageStore, editableIn, fakeBridge, gatherPolicy, loadRulesKit, loadRulesPolicy, mcp, noopLog, tick, userDecides} = kit;
export type AcpSessionOptions = ConstructorParameters<TestKit['AcpSession']>[0];

// A stand-in for `grok agent stdio`: the test answers each request the client sends.
export class FakeAgent extends kit.FakeAgent {
	constructor(id?: string) {
		super(id);
		Object.assign(this.handlers, {
			initialize: () => ({protocolVersion: 1, agentCapabilities: {loadSession: true}, authMethods: [{id: 'cached_token'}, {id: 'grok.com'}]}),
			'session/new': () => ({sessionId: this.id, modes: {currentModeId: 'default', availableModes: [{id: 'default'}, {id: 'plan'}]}, configOptions: [{id: 'model', currentValue: 'grok-4.6'}]}),
		});
	}
}
