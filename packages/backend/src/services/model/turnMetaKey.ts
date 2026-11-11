/**
 * The additional_kwargs key a message's turn metadata (turnMeta's GyTurnMetaV2) is stored under. Every history
 * database holds it, so it never changes. It has a module of its own so the history store and its upgrade worker can
 * read it without loading the message code turnMeta needs; everything else imports it from turnMeta.
 */
export const GY_TURN_META_KEY = 'gyshell_turn'
