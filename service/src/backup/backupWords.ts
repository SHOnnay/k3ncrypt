/** The 256 Backup v1 recovery words, identical and in the same order as Android's BackupWords.LIST (docs/design/BACKUP_V1.md). */
export const BACKUP_WORDS: readonly string[] = Object.freeze(`
    able acid acorn actor adapt admit adult agent agree ahead alarm album alert alien alley allow
    amber anchor angle ankle apple april arena argue armor army arrow artist aspect atom audio august
    aunt autumn avoid awake badge bakery balance bamboo banana banner barrel basket beach beauty begin belt
    bench berry bicycle bird blanket blossom board bottle bounce brain branch bread breeze brick bridge bronze
    brother bucket buffalo bundle butter cabin cable cactus camera camp candle canyon captain carbon cargo carpet
    castle catalog cattle ceiling cement center chalk change chapter cherry chicken chimney choice cinema circle citizen
    civil clarify classic clever cliff clinic clock cloud clown cluster coast cobalt coconut coffee collect comet
    comfort copper coral cotton couch country cousin cradle crater credit cricket crystal culture current curtain cushion
    dairy dance danger daring dawn debate decade degree delta dentist depart desert detail diamond diary dinner
    dolphin donkey double dragon drama drift drum dune during dust eagle earth echo eclipse effort eight
    elbow elder elephant elite embark ember emerald empire enjoy enough entry envelope equal erosion escape essay
    evening exact exhibit exotic express fabric faculty falcon family famous fancy farmer fashion feather fence festival
    fiber field figure filter finger flame flavor fleet flight flower fluid focus forest fossil fountain fragile
    frame frost fruit future galaxy garden garlic gather gentle giant ginger glacier glass globe glory goat
    golden gorilla gossip grain grape gravity green guitar habit hammer harbor harvest hazard heart helmet hero
    hidden highway hockey holiday honey horizon hotel hunter icon idea igloo image impact income index indoor
`.trim().split(/\s+/));

if (BACKUP_WORDS.length !== 256 || new Set(BACKUP_WORDS.map((word) => word.slice(0, 4))).size !== 256) {
    throw new Error('Backup word list is damaged.');
}
