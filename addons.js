// Sides that come with a dish, and the extras the counter offers with it. The rules follow
// the menu's kitchen and category names, so a café without these sections offers nothing.
// Extras are ordinary menu items at the menu's own price; one that is switched off on the
// Menu tab is not offered.

// Free with the dish: the customer picks one.
export const SIDES = ['4 Pav', '2 Chapati', '1 Laccha'];
const EXTRA_BREADS = ['Butter Pav Jodi', 'Butter Chapati', 'Lachha Paratha'];
const COFFEES = ['Thick Coffee', 'Classic Coffee'];

const WITH_SIDES = ['Pancham|Delight Dishes', 'Pancham|Bhurji Special'];
const WITH_COFFEE = [...WITH_SIDES, ...['Sandwich', 'Burger', 'Pizza', 'Quick Bites', 'Momos', 'Maggi'].map((c) => `Fresco|${c}`)];
// An order that already has one of these is not offered a coffee.
const DRINKS = ['Cold Brews', 'Ice Tea', 'Hot Brews', 'Shakes', 'Mojito', 'Tea', 'Cold Drinks', 'Combo'];

const section = (i) => `${i.kitchen}|${i.category}`;

export const sidesFor = (item) => (WITH_SIDES.includes(section(item)) ? SIDES : []);

// What to offer after `item` is tapped, given the lines already in the order.
// null when there is nothing to ask.
export function offersFor(item, menuItems, lines) {
  const onMenu = (names, kitchen) => names.map((n) => menuItems.find((i) => i.item === n && i.kitchen === kitchen)).filter(Boolean);
  const sides = sidesFor(item);
  const extras = sides.length ? onMenu(EXTRA_BREADS, 'Pancham') : [];
  const hasDrink = lines.some((l) => DRINKS.includes(l.category));
  const drinks = WITH_COFFEE.includes(section(item)) && !hasDrink ? onMenu(COFFEES, 'Fresco') : [];
  return sides.length + extras.length + drinks.length ? { sides, extras, drinks } : null;
}
