'use strict';

const { ChannelType, Collection, OverwriteType, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { createTestBot } = require('../helpers/bot-factory');
const { createMockMessage } = require('../helpers/mock-discord');

const { ViewChannel, SendMessages } = PermissionFlagsBits;

describe('Journal owner access', () => {
    let bot, spies;

    beforeEach(() => {
        spies = ['log', 'error'].map(level => jest.spyOn(console, level).mockImplementation(() => {}));
        bot = createTestBot();
    });
    afterEach(() => spies.forEach(spy => spy.mockRestore()));

    describe('signing up with an existing journal', () => {
        const signUp = async (overwrites) => {
            const edit = jest.fn().mockResolvedValue(undefined);
            const journal = { id: 'j', name: 'alice-journal', permissionOverwrites: { cache: new Map(overwrites), edit } };
            bot.db.query = jest.fn().mockResolvedValue({ rows: [{ channel_id: 'j' }] });
            bot.client.channels = { fetch: jest.fn().mockResolvedValue(journal) };
            await bot.ensureUserHasJournal(createMockMessage(), { id: 'alice' });
            expect(console.error).not.toHaveBeenCalled();
            return edit;
        };
        const allow = (...bits) => ({ allow: new PermissionsBitField(bits) });

        it('gives a returning player access again', async () => {
            const edit = await signUp([]);
            expect(edit).toHaveBeenCalledWith('alice',
                expect.objectContaining({ ViewChannel: true, SendMessages: true }), { type: OverwriteType.Member });
        });

        it('repairs an owner who can see but not write', async () => {
            expect(await signUp([['alice', allow(ViewChannel)]])).toHaveBeenCalledTimes(1);
        });

        it('leaves a journal alone when the owner already has access', async () => {
            expect(await signUp([['alice', allow(ViewChannel, SendMessages)]])).not.toHaveBeenCalled();
        });
    });

    describe('Wolf.fix_journals', () => {
        const fix = async (lookups) => {
            const names = Object.keys(lookups);
            const parent = { id: 'cat', name: 'Journals', type: ChannelType.GuildCategory };
            const message = createMockMessage();
            message.guild.channels.cache = new Collection([['cat', parent], ...names.map(name => [name, {
                id: name, name: `${name}-journal`, parent, permissionOverwrites: { edit: jest.fn().mockResolvedValue(undefined) },
            }])]);
            message.guild.members.fetch = jest.fn(id => lookups[id] ? Promise.reject(lookups[id]) : Promise.resolve({ id }));
            bot.db.query = jest.fn().mockResolvedValue({ rows: names.map(name => ({ channel_id: name, user_id: name })) });
            const edit = jest.fn().mockResolvedValue({});
            message.reply = jest.fn().mockResolvedValue({ edit });
            await bot.handleFixJournals(message);
            return edit.mock.calls.at(-1)[0];
        };
        const unknownMember = Object.assign(new Error('Unknown Member'), { code: 10007 });

        it('does not report players who left as problems', async () => {
            const text = await fix({ alice: null, bob: unknownMember });
            expect(text).toBe('✅ Successfully fixed permissions for all 2 journal channels.\n' +
                'ℹ️ 1 belongs to players who left the server. They get access back when they sign up again.');
        });

        it('says nothing about departed players when there are none', async () => {
            expect(await fix({ alice: null })).toBe('✅ Successfully fixed permissions for all 1 journal channels.');
        });

        it('still reports a lookup that failed for another reason', async () => {
            const text = await fix({ alice: new Error('Request timed out'), bob: unknownMember });
            expect(text).toContain('⚠️ Completed with issues for 1 journals:');
            expect(text).toContain('alice-journal could not look up user alice: Request timed out');
            expect(text).not.toContain('bob');
        });
    });
});
