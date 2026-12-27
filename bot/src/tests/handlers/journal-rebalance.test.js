'use strict';

// Uses real discord.js channels with only the REST calls stubbed: the bugs covered here came
// from how discord.js updates its cache, which hand-written mocks don't reproduce.
const { Client, ChannelType } = require('discord.js');
const { createTestBot } = require('../helpers/bot-factory');

const GUILD = '1';
const OWNER_ALLOW = '3072';

describe('Journal rebalancing', () => {
    let bot, client, guild, raw, nextId, spies;

    beforeEach(() => {
        spies = ['log', 'warn', 'error'].map(level => jest.spyOn(console, level).mockImplementation(() => {}));
        bot = createTestBot();
        client = new Client({ intents: [] });
        guild = client.guilds._add({
            id: GUILD, name: 'Test Guild', channels: [], members: [],
            roles: [{ id: GUILD, name: '@everyone', permissions: '0' }],
        });
        raw = new Map();
        nextId = 100;

        client.rest.patch = jest.fn(async (route, { body }) => {
            const id = route.split('/').pop();
            if (id === 'channels') { // bulk position update
                for (const { id: channelId, position } of body) if (position !== undefined) raw.get(channelId).position = position;
                return undefined;
            }
            const data = { ...raw.get(id) };
            for (const [key, value] of Object.entries(body)) if (value !== undefined) data[key] = value;
            data.permission_overwrites = data.permission_overwrites.map(o => ({
                ...o, allow: String(o.allow.bitfield ?? o.allow), deny: String(o.deny.bitfield ?? o.deny),
            }));
            raw.set(id, data);
            return data;
        });
        client.rest.post = jest.fn(async (route, { body }) => addRaw({ ...body, permission_overwrites: [] }));
        client.rest.delete = jest.fn(async (route) => {
            const id = route.split('/').pop();
            raw.delete(id);
            guild.channels.cache.delete(id);
        });
        // Every permission edit triggers a channel update that refills the overwrite cache
        client.rest.put = jest.fn(async (route) => {
            if (client.rest.put.mock.calls.length > 500) throw new Error('permission edits never end');
            client.actions.ChannelUpdate.handle(raw.get(route.split('/')[2]));
        });
        // Ordering inside a category is not under test
        bot.alphabetizeJournalsInCategory = jest.fn().mockResolvedValue(undefined);
    });

    afterEach(async () => {
        spies.forEach(spy => spy.mockRestore());
        await client.destroy();
    });

    function addRaw(data) {
        const channel = { id: String(nextId++), guild_id: GUILD, position: raw.size, ...data };
        raw.set(channel.id, channel);
        return channel;
    }
    function addCategory(name) {
        return client.channels._add(addRaw({
            name, type: ChannelType.GuildCategory,
            permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: '1024' }],
        }), guild);
    }
    function addJournals(category, names) {
        names.forEach(name => {
            const owner = String(nextId + 5000);
            client.channels._add(addRaw({
                name: `${name}-journal`, type: ChannelType.GuildText, parent_id: category.id,
                permission_overwrites: [{ id: owner, type: 1, allow: OWNER_ALLOW, deny: '0' }],
            }), guild);
        });
    }
    const many = (letter, count) => Array.from({ length: count }, (_, i) => `${letter}${String(i).padStart(2, '0')}`);
    const categories = () => guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory);
    const journals = () => guild.channels.cache.filter(c => c.type === ChannelType.GuildText);
    const sizes = () => Object.fromEntries(categories().map(c => [c.name, journals().filter(j => j.parentId === c.id).size]));
    const moves = () => client.rest.patch.mock.calls.filter(([, { body }]) => body.parent_id);
    const expectOwnersKept = () => {
        for (const journal of journals().values()) {
            const owner = journal.permissionOverwrites.cache.get(String(Number(journal.id) + 5000));
            expect(owner?.allow.bitfield).toBe(BigInt(OWNER_ALLOW));
        }
    };

    // The Origins layout on 2026-12-24: one signup left "Journals (A-J)" empty next to a new "(A-K)"
    function originsLayout() {
        const first = addCategory('Journals (A-J)');
        const second = addCategory('Journals (K-Z)');
        addJournals(first, [...many('a', 20), ...many('j', 23)]);
        addJournals(second, [...many('k', 5), ...many('z', 40)]);
        return { first, second };
    }

    it('renames the category and moves one journal when the letter range shifts', async () => {
        const { first, second } = originsLayout();

        await bot.checkAndRebalanceJournals(guild);

        expect(sizes()).toEqual({ 'Journals (A-K)': 44, 'Journals (K-Z)': 44 });
        expect([...categories().keys()]).toEqual([first.id, second.id]);
        expect(moves()).toHaveLength(1);
        expect(client.rest.post).not.toHaveBeenCalled();
    });

    it('keeps every journal\'s own permissions, without re-sending any', async () => {
        originsLayout();

        await bot.checkAndRebalanceJournals(guild);

        expectOwnersKept();
        expect(client.rest.put).not.toHaveBeenCalled();
    });

    it('does not wait for the rename', async () => {
        const { first } = originsLayout();
        first.setName = jest.fn(() => new Promise(() => {})); // rate limited

        await bot.checkAndRebalanceJournals(guild);

        expect(first.setName).toHaveBeenCalledWith('Journals (A-K)');
    });

    it('splits a single category, creating only the one that is missing', async () => {
        const only = addCategory('Journals');
        addJournals(only, [...many('a', 25), ...many('m', 25)]);

        await bot.checkAndRebalanceJournals(guild);

        expect(sizes()).toEqual({ 'Journals (A-A)': 25, 'Journals (M-M)': 25 });
        expect(client.rest.post).toHaveBeenCalledTimes(1);
        expectOwnersKept();
    });

    it('deletes a leftover empty category but never one with channels in it', async () => {
        originsLayout();
        addCategory('Journals (A-L)');
        const kept = addCategory('Journals (old)');
        client.channels._add(addRaw({
            name: 'notes', type: ChannelType.GuildText, parent_id: kept.id, permission_overwrites: [],
        }), guild);

        await bot.checkAndRebalanceJournals(guild);

        expect(categories().map(c => c.name).sort()).toEqual(['Journals (A-K)', 'Journals (K-Z)', 'Journals (old)']);
    });

    it('swaps journals when one of the categories is at the 50 channel limit', async () => {
        const first = addCategory('Journals (A-M)');
        const second = addCategory('Journals (M-Z)');
        addJournals(first, [...many('a', 45), ...many('z', 5)]);
        addJournals(second, [...many('b', 3), ...many('z', 45).map(n => `${n}x`)]);
        let largest = 0;
        const patch = client.rest.patch;
        client.rest.patch = jest.fn(async (...args) => {
            const data = await patch(...args);
            largest = Math.max(largest, ...[first, second].map(c => [...raw.values()].filter(r => r.parent_id === c.id).length));
            return data;
        });

        await bot.checkAndRebalanceJournals(guild);

        expect(Object.values(sizes())).toEqual([49, 49]);
        expect(largest).toBeLessThanOrEqual(50);
    });

    it('carries on when one journal cannot be moved', async () => {
        const only = addCategory('Journals');
        addJournals(only, [...many('a', 25), ...many('m', 25)]);
        journals().find(j => j.name === 'm00-journal').setParent = jest.fn().mockRejectedValue(new Error('Missing Access'));

        await bot.checkAndRebalanceJournals(guild);

        expect(sizes()).toEqual({ 'Journals (A-A)': 26, 'Journals (M-M)': 24 });
    });

    it('Wolf.balance_journals uses the same path and reports the result', async () => {
        originsLayout();
        bot.hasModeratorPermissions = jest.fn().mockReturnValue(true);
        const edit = jest.fn().mockResolvedValue({});
        const message = { guild, member: {}, reply: jest.fn().mockResolvedValue({ edit }) };

        await bot.handleBalanceJournals(message);

        expect(sizes()).toEqual({ 'Journals (A-K)': 44, 'Journals (K-Z)': 44 });
        expectOwnersKept();
        const embed = edit.mock.calls.at(-1)[0].embeds[0].data;
        expect(embed.fields.find(f => f.name === 'Categories Created').value).toBe('0');
        expect(embed.fields.find(f => f.name === 'Journals Moved').value).toBe('1');
    });
});
