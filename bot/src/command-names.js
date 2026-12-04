// Every command name the router in werewolf-bot.js handles. Keep in sync with its switch
// (command-names.test.js checks this).
const COMMAND_NAMES = [
    'mod', 'unmod', 'setup', 'create', 'in', 'out', 'remove_signup', 'start', 'vote', 'retract',
    'next', 'rollback', 'end', 'winner', 'help', 'refresh', 'server_roles', 'alive', 'dead',
    'players', 'kill', 'inlist', 'signups', 'add_channel', 'wolf_dead', 'recovery', 'journal',
    'journal_link', 'journal_owner', 'journal_unlink', 'journal_assign', 'journal_grant_pin',
    'fix_journals', 'server', 'roles_list', 'my_journal', 'rename_journal', 'balance_journals',
    'populate_journals', 'ia', 'iaself', 'ia_history', 'silent', 'speed', 'speed_check',
    'settings', 'create_vote', 'get_votes', 'votecount', 'ratio', 'wolves_alive', 'add_in',
    'not_voted', 'lssv', 'archive', 'archive_local', 'sync_members', 'role_config',
    'channel_config', 'feedback', 'perms_audit', 'set_voting_booth', 'meme', 'peed', 'mylo',
    'wolf_list', 'lockdown', 'perms_test', 'scuff', 'delete_category',
];

// Longest command, in words, someone might type with spaces ("journal grant pin")
const MAX_COMMAND_WORDS = 3;

const squash = (name) => name.toLowerCase().replace(/_/g, '');

const BY_SQUASHED = new Map(COMMAND_NAMES.map(name => [squash(name), name]));

/**
 * Resolve what was typed after the prefix to a command name, ignoring underscores and
 * allowing the words of a command to be separated by spaces, so `iaself`, `ia_self` and
 * `ia self` all reach `iaself`. The longest match wins (`speed check` is `speed_check`,
 * not `speed` with argument "check").
 *
 * @param {string[]} words - the message split on spaces, prefix removed
 * @returns {{ command: string, args: string[] }} command is the lowercased first word
 *   when nothing matches, so unknown commands behave as before
 */
function resolveCommand(words) {
    const maxWords = Math.min(MAX_COMMAND_WORDS, words.length);
    for (let count = maxWords; count >= 1; count--) {
        const name = BY_SQUASHED.get(squash(words.slice(0, count).join('')));
        if (name) return { command: name, args: words.slice(count) };
    }
    return { command: (words[0] || '').toLowerCase(), args: words.slice(1) };
}

module.exports = { COMMAND_NAMES, resolveCommand };
