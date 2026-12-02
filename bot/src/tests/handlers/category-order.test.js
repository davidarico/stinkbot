'use strict';

const { ChannelType, Collection } = require('discord.js');
const { createTestBot } = require('../helpers/bot-factory');

describe('Category ordering (feedback #109)', () => {
    let bot;
    let logSpy;

    beforeEach(() => {
        bot = createTestBot();
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        logSpy.mockRestore();
    });

    const category = (id, name, rawPosition) => ({ id, name, rawPosition, type: ChannelType.GuildCategory });

    // A guild whose setPositions applies the new positions to the cache, like discord.js does
    function makeGuild(categories) {
        const cache = new Collection(categories.map(c => [c.id, c]));
        const guild = {
            id: 'guild-1',
            name: 'Test Guild',
            channels: {
                cache,
                setPositions: jest.fn(async (positions) => {
                    for (const { channel, position } of positions) cache.get(channel).rawPosition = position;
                }),
            },
        };
        return guild;
    }

    const order = (guild) => bot.getSortedCategories(guild).map(c => c.name);

    describe('positionNewGameCategories', () => {
        // The layout on the server when feedback #109 came in: the newest game category had
        // been renamed, so the old name match skipped it and anchored on Game 559 instead
        function feedbackLayout() {
            return [
                category('10', 'Werewolf Front Office', 0),
                category('11', 'General', 1),
                category('12', 'Game Basics', 2),
                category('20', 'Journals (1-K)', 3),
                category('21', 'Journals (L-Y)', 4),
                category('560', 'Game 560 - Mountainous 3', 5),
                category('559', 'Game 559', 6),
                category('558', 'Game 558', 7),
                category('561', 'Game 561', 8), // just created, Discord puts it at the bottom
            ];
        }

        it('puts the new game above the earlier games and the journals right under it, in one update', async () => {
            const guild = makeGuild(feedbackLayout());
            bot.db.query = jest.fn().mockResolvedValue({
                rows: [{ category_id: '558' }, { category_id: '559' }, { category_id: '560' }, { category_id: '561' }],
            });

            await bot.positionNewGameCategories(guild, guild.channels.cache.get('561'), 'guild-1', { game_name: null });

            expect(guild.channels.setPositions).toHaveBeenCalledTimes(1);
            expect(order(guild)).toEqual([
                'Werewolf Front Office', 'General', 'Game Basics',
                'Game 561', 'Journals (1-K)', 'Journals (L-Y)',
                'Game 560 - Mountainous 3', 'Game 559', 'Game 558',
            ]);
        });

        it('recognises renamed game categories by name when the games table does not know them', async () => {
            const guild = makeGuild(feedbackLayout());
            bot.db.query = jest.fn().mockResolvedValue({ rows: [] });

            await bot.positionNewGameCategories(guild, guild.channels.cache.get('561'), 'guild-1', { game_name: null });

            expect(order(guild).slice(3, 7)).toEqual(['Game 561', 'Journals (1-K)', 'Journals (L-Y)', 'Game 560 - Mountainous 3']);
        });

        it('puts Active Journals first among the journal categories', async () => {
            const guild = makeGuild([
                category('20', 'Journals (A-K)', 0),
                category('30', 'Active Journals', 1),
                category('21', 'Journals (L-Z)', 2),
                category('5', 'Game 5', 3),
                category('6', 'Game 6', 4),
            ]);
            bot.db.query = jest.fn().mockResolvedValue({ rows: [{ category_id: '5' }] });

            await bot.positionNewGameCategories(guild, guild.channels.cache.get('6'), 'guild-1', { game_name: null });

            expect(order(guild)).toEqual(['Game 6', 'Active Journals', 'Journals (A-K)', 'Journals (L-Z)', 'Game 5']);
        });

        it('leaves the first game of a server in place and puts the journals under it', async () => {
            const guild = makeGuild([
                category('20', 'Journals', 0),
                category('11', 'General', 1),
                category('1', 'Game 1', 2),
            ]);
            bot.db.query = jest.fn().mockResolvedValue({ rows: [{ category_id: '1' }] });

            await bot.positionNewGameCategories(guild, guild.channels.cache.get('1'), 'guild-1', { game_name: null });

            expect(order(guild)).toEqual(['General', 'Game 1', 'Journals']);
        });

        it('sends nothing when everything is already in place', async () => {
            const guild = makeGuild([
                category('561', 'Game 561', 0),
                category('20', 'Journals (1-K)', 1),
                category('560', 'Game 560', 2),
            ]);
            bot.db.query = jest.fn().mockResolvedValue({ rows: [{ category_id: '560' }] });

            const moved = await bot.positionNewGameCategories(guild, guild.channels.cache.get('561'), 'guild-1', { game_name: null });

            expect(moved).toBe(false);
            expect(guild.channels.setPositions).not.toHaveBeenCalled();
        });
    });

    describe('placeNewJournalCategory', () => {
        it('puts the first new category of a rebalance where the old journal categories are', async () => {
            const guild = makeGuild([
                category('12', 'Game Basics', 0),
                category('561', 'Game 561', 1),
                category('20', 'Journals (1-L)', 2),
                category('21', 'Journals (L-Y)', 3),
                category('560', 'Game 560', 4),
                category('22', 'Journals (1-K)', 5), // just created
            ]);
            const existing = [guild.channels.cache.get('20'), guild.channels.cache.get('21')];

            await bot.placeNewJournalCategory(guild, guild.channels.cache.get('22'), { existing }, 'test');

            expect(order(guild)).toEqual(['Game Basics', 'Game 561', 'Journals (1-K)', 'Journals (1-L)', 'Journals (L-Y)', 'Game 560']);
        });

        it('puts later new categories after the previous one', async () => {
            const guild = makeGuild([
                category('20', 'Journals (1-K)', 0),
                category('21', 'Journals (K-Y)', 1),
                category('560', 'Game 560', 2),
                category('22', 'Journals (L-Y)', 3), // just created
            ]);

            await bot.placeNewJournalCategory(guild, guild.channels.cache.get('22'), {
                previous: guild.channels.cache.get('20'),
            }, 'test');

            expect(order(guild)).toEqual(['Journals (1-K)', 'Journals (L-Y)', 'Journals (K-Y)', 'Game 560']);
        });

        it('marks the reorder as the bot\'s so the position watcher can tell', async () => {
            const guild = makeGuild([category('20', 'Journals (1-K)', 0), category('22', 'Journals (L-Y)', 1)]);
            guild.channels.cache.get('22').rawPosition = -1;

            expect(bot.wasCategoryReorderedByBot('guild-1')).toBe(false);
            await bot.placeNewJournalCategory(guild, guild.channels.cache.get('22'), {
                previous: guild.channels.cache.get('20'),
            }, 'test');
            expect(bot.wasCategoryReorderedByBot('guild-1')).toBe(true);
        });
    });
});
