/**
 * Steps of desktop control that are asked every time, in Auto mode too: those that look as if they send, pay, delete or
 * confirm something, which cannot be taken back. What a control does is told by its name, in the languages below, and
 * what a key does by what has the focus. It is a net, not a proof: a control can be called anything. So keys work the
 * other way round: those known to only move, select or type go unasked, and the others ask.
 */
import type { DesktopElement, KeyPress } from './desktop';

/** Without accents and in lower case, so one spelling stands for all: Löschen, LOSCHEN. */
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** The words, whole ones only: "Envoyer", not "Messages envoyés". */
const words = (list: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?:${fold(list).trim().split(/\s*,\s*/).join('|')})(?![\\p{L}\\p{N}])`, 'u');

/** English, French, German, Spanish, Italian, Portuguese, Dutch. */
const NAMES: { means: string; words: RegExp }[] = [
    { means: 'It looks as if it pays or orders something.', words: words(`pay, pay now, buy, purchase, checkout, check out, place order, place your order, order now, donate, subscribe, transfer,
        payer, acheter, commander, passer la commande, passer commande, s'abonner, faire un don, virer,
        zahlen, bezahlen, kaufen, bestellen, uberweisen, spenden, abonnieren,
        pagar, comprar, realizar pedido, hacer pedido, transferir, donar, suscribirse,
        paga, pagare, acquista, acquistare, compra, ordina, trasferisci, dona, abbonati,
        finalizar compra, finalizar pedido, doar, assinar,
        betalen, kopen, afrekenen, overmaken, doneren, abonneren`) },
    { means: 'It looks as if it deletes something.', words: words(`delete, erase, remove, discard, uninstall, wipe, empty trash, empty bin, empty recycle bin,
        supprimer, effacer, retirer, desinstaller, vider la corbeille, ignorer les modifications,
        loschen, entfernen, verwerfen, deinstallieren, papierkorb leeren,
        eliminar, borrar, suprimir, quitar, descartar, desinstalar, vaciar papelera, vaciar la papelera,
        elimina, eliminare, cancella, cancellare, rimuovi, scarta, disinstalla, svuota cestino,
        excluir, apagar, remover, esvaziar lixeira,
        verwijderen, wissen, prullenbak legen`) },
    { means: 'It looks as if it sends or publishes something.', words: words(`send, submit, publish, post, share, tweet,
        envoyer, soumettre, publier, partager, poster, transmettre,
        senden, absenden, abschicken, versenden, veroffentlichen, teilen, posten, einreichen,
        enviar, publicar, compartir,
        invia, inviare, pubblica, pubblicare, condividi,
        partilhar, compartilhar, submeter,
        verzenden, versturen, publiceren, delen, plaatsen, indienen`) },
    { means: 'It confirms something.', words: words(`ok, yes, confirm, agree, accept, oui, confirmer, valider, accepter, ja, bestatigen, akzeptieren, si, confirmar, aceptar,
        conferma, accetta, sim, aceitar, bevestigen, accepteren`) },
];

/** A field one searches or goes to an address with: Enter there sends nothing to anyone. */
const SEARCHES = words('search, find, filter, address, address bar, url, recherche, rechercher, adresse, suche, suchen, buscar, busqueda, direccion, cerca, indirizzo, pesquisar, endereco, zoeken, adres');

const typesIn = (element: DesktopElement | undefined): boolean => !!element?.actions.includes('type');

/** Why a click on this control is asked, or undefined when it may go unasked. */
export function riskyControl(element: DesktopElement): string | undefined {
    const name = fold(element.name);
    if (!name.trim()) { return /button/.test(element.role) ? 'It has no name, so what it does cannot be told.' : undefined; }
    return NAMES.find(kind => kind.words.test(name))?.means;
}

/** Keys that only move the focus, the view or the selection, or close a menu. */
const MOVES = new Set(['tab', 'escape', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown']);
/** Ctrl (or Command) with these: select, copy, paste, undo, find, save, a new tab, bold… */
const KNOWN_SHORTCUTS = new Set([...'acvxzyfstlbiurno+-0', 'up', 'down', 'left', 'right', 'home', 'end', 'tab', 'pageup', 'pagedown']);

/**
 * Why these keys are asked, or undefined when they may go unasked. `focused`: what has the focus when they are pressed;
 * after a Tab, that is not known any more.
 */
export function riskyKeys(presses: readonly KeyPress[], focused: DesktopElement | undefined): string | undefined {
    let at = focused;
    for (const { key, modifiers } of presses) {
        const held = modifiers.filter(modifier => modifier !== 'shift');
        const command = held.length === 1 && (held[0] === 'ctrl' || held[0] === 'meta');
        if (key === 'enter') {
            if (held.length) { return 'This shortcut sends the message in many programs.'; }
            if (typesIn(at) && SEARCHES.test(fold(at!.name))) { continue; }
            return at && !typesIn(at) ? riskyControl(at) ?? 'Enter may confirm or send what is in the window.' : 'Enter may send or confirm what was typed.';
        }
        if (held.length && !(command && KNOWN_SHORTCUTS.has(key))) { return 'What this shortcut does in this program is not known.'; }
        if (command || /^f\d+$/.test(key)) { continue; }
        if (MOVES.has(key)) { if (key === 'tab') { at = undefined; } continue; }
        // A letter, Space, Delete: typed in a field; elsewhere a shortcut, a press of a button, or a file deleted
        if (typesIn(at)) { continue; }
        if (key === 'delete' || key === 'backspace') { return 'Outside a text field, it may delete what is selected.'; }
        return (key === 'space' && at && riskyControl(at)) || 'Outside a text field, this key may be a shortcut for anything.';
    }
    return undefined;
}

/** What is filled in around a step that is asked (To, Subject…), for the person to check: a line for each, 6 at most. */
export function filledFields(elements: readonly DesktopElement[]): string[] {
    return elements.filter(element => typesIn(element) && element.value?.trim() && !/password/.test(element.role) && !SEARCHES.test(fold(element.name)))
        .slice(0, 6).map(element => `${(element.name || element.role).replace(/\s+/g, ' ').slice(0, 40)}: ${element.value!.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
}
