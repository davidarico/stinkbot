const fs = require('fs');
const path = require('path');
const { COMMAND_NAMES, resolveCommand } = require('../command-names');

describe('resolveCommand', () => {
    const resolve = (text) => resolveCommand(text.split(/ +/));

    test.each([
        ['iaself', 'iaself'],
        ['ia_self', 'iaself'],
        ['ia self', 'iaself'],
        ['IA_Self', 'iaself'],
        ['speed_check', 'speed_check'],
        ['speedcheck', 'speed_check'],
        ['speed check', 'speed_check'],
        ['addin', 'add_in'],
        ['add in', 'add_in'],
        ['in_list', 'inlist'],
        ['vote count', 'votecount'],
        ['vote_count', 'votecount'],
        ['journal grant pin', 'journal_grant_pin'],
        ['set voting booth', 'set_voting_booth'],
        ['removesignup', 'remove_signup'],
    ])('%s -> %s', (typed, expected) => {
        expect(resolve(typed).command).toBe(expected);
    });

    test('keeps the remaining words as args', () => {
        expect(resolve('add in <@123>')).toEqual({ command: 'add_in', args: ['<@123>'] });
        expect(resolve('speed 5 🔥')).toEqual({ command: 'speed', args: ['5', '🔥'] });
        expect(resolve('vote <@123>')).toEqual({ command: 'vote', args: ['<@123>'] });
        expect(resolve('ia 2026-12-01')).toEqual({ command: 'ia', args: ['2026-12-01'] });
        expect(resolve('in')).toEqual({ command: 'in', args: [] });
    });

    test('unknown commands fall through lowercased with args', () => {
        expect(resolve('Bogus thing')).toEqual({ command: 'bogus', args: ['thing'] });
    });

    test('COMMAND_NAMES matches the router switch', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'werewolf-bot.js'), 'utf8');
        const routed = [...source.matchAll(/^\s+case '([a-z_]+)':/gm)].map(m => m[1]);
        expect([...routed].sort()).toEqual([...COMMAND_NAMES].sort());
    });
});

describe('handleMessage routing with command name variants', () => {
    const { createTestBot } = require('./helpers/bot-factory');
    const { createMockMessage } = require('./helpers/mock-discord');

    const run = async (content) => {
        const bot = createTestBot();
        bot.handleIA = jest.fn();
        bot.handleSpeedCheck = jest.fn();
        bot.generateFunnyResponse = jest.fn().mockResolvedValue(null);
        const message = createMockMessage({ content });
        await bot.handleMessage(message);
        return { bot, message };
    };

    test.each(['Wolf.iaself', 'Wolf.ia_self', 'Wolf.ia self', 'wolf.IA Self'])(
        '%s reaches iaself as a player', async (content) => {
            const { bot, message } = await run(content);
            expect(bot.handleIA).toHaveBeenCalledWith(message, [], { onlyUserId: 'user-123' });
        });

    test.each(['Wolf.speed_check', 'Wolf.speedcheck', 'Wolf.speed check'])(
        '%s reaches speed_check as a player', async (content) => {
            const { bot } = await run(content);
            expect(bot.handleSpeedCheck).toHaveBeenCalled();
        });

    test('Wolf.ia (mod only) is still refused for a player', async () => {
        const { bot, message } = await run('Wolf.ia');
        expect(bot.handleIA).not.toHaveBeenCalled();
        expect(message.reply).toHaveBeenCalledWith(expect.stringContaining('Unknown command'));
    });
});
