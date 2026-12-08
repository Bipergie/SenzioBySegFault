import { useLayoutEffect, useRef, useState } from 'preact/hooks'

const categories: { label: string; emojis: [emoji: string, label: string][] }[] = [
  { label: 'Visages', emojis: [
    ['😀', 'Grand sourire'], ['😊', 'Sourire'], ['😂', 'Larmes de joie'], ['🤣', 'Mort de rire'],
    ['😉', 'Clin d’œil'], ['🥰', 'Visage amoureux'], ['😍', 'Yeux en cœur'], ['😎', 'Lunettes de soleil'],
    ['🤔', 'Réflexion'], ['🙃', 'Tête à l’envers'], ['😴', 'Sommeil'], ['😮', 'Surprise'],
    ['😅', 'Sourire gêné'], ['🥹', 'Ému'], ['😭', 'Sanglots'], ['😤', 'Agacé'], ['🤩', 'Yeux étoilés'], ['🤗', 'Câlin'],
  ] },
  { label: 'Gestes et personnes', emojis: [
    ['👍', 'Pouce levé'], ['👎', 'Pouce baissé'], ['👏', 'Applaudissements'], ['🙌', 'Mains levées'],
    ['👋', 'Salut'], ['🙏', 'Mains jointes'], ['🤝', 'Poignée de main'], ['✌️', 'Victoire'],
    ['💪', 'Biceps'], ['🤞', 'Doigts croisés'], ['👌', 'OK'], ['🫶', 'Mains en cœur'],
    ['👀', 'Yeux'], ['👂', 'Oreille'], ['🧑‍💻', 'Informatique'], ['🧑‍🎓', 'Études'], ['💃', 'Danse'], ['🙋', 'Main levée'],
  ] },
  { label: 'Cœurs et symboles', emojis: [
    ['❤️', 'Cœur rouge'], ['🧡', 'Cœur orange'], ['💛', 'Cœur jaune'], ['💚', 'Cœur vert'],
    ['💙', 'Cœur bleu'], ['💜', 'Cœur violet'], ['🖤', 'Cœur noir'], ['🤍', 'Cœur blanc'],
    ['💔', 'Cœur brisé'], ['💕', 'Deux cœurs'], ['✨', 'Étincelles'], ['⭐', 'Étoile'],
    ['💯', 'Cent pour cent'], ['✅', 'Coche'], ['❌', 'Croix'], ['❗', 'Exclamation'], ['❓', 'Question'], ['🔔', 'Cloche'],
  ] },
  { label: 'Animaux et nature', emojis: [
    ['🐱', 'Chat'], ['🐶', 'Chien'], ['🦊', 'Renard'], ['🐼', 'Panda'], ['🦉', 'Hibou'], ['🦋', 'Papillon'],
    ['🐝', 'Abeille'], ['🐙', 'Pieuvre'], ['🌻', 'Tournesol'], ['🌷', 'Tulipe'], ['🌱', 'Pousse'], ['🌴', 'Palmier'],
    ['☀️', 'Soleil'], ['🌙', 'Lune'], ['🌈', 'Arc-en-ciel'], ['🌧️', 'Pluie'], ['❄️', 'Flocon'], ['🔥', 'Feu'],
  ] },
  { label: 'Cuisine', emojis: [
    ['🍎', 'Pomme'], ['🍓', 'Fraise'], ['🍋', 'Citron'], ['🥑', 'Avocat'], ['🥐', 'Croissant'], ['🥖', 'Baguette'],
    ['🧀', 'Fromage'], ['🍕', 'Pizza'], ['🍔', 'Hamburger'], ['🍟', 'Frites'], ['🍣', 'Sushi'], ['🍜', 'Nouilles'],
    ['🍦', 'Glace'], ['🍫', 'Chocolat'], ['🎂', 'Gâteau'], ['☕', 'Café'], ['🍵', 'Thé'], ['🧃', 'Jus'],
  ] },
  { label: 'Activités et objets', emojis: [
    ['🎉', 'Fête'], ['🎁', 'Cadeau'], ['🎈', 'Ballon de fête'], ['🏆', 'Trophée'], ['⚽', 'Football'], ['🏀', 'Basket'],
    ['🎮', 'Jeu vidéo'], ['🎵', 'Musique'], ['🎸', 'Guitare'], ['📚', 'Livres'], ['✏️', 'Crayon'], ['💡', 'Idée'],
    ['📷', 'Photo'], ['📅', 'Calendrier'], ['💻', 'Ordinateur'], ['🚀', 'Fusée'], ['🚲', 'Vélo'], ['✈️', 'Avion'],
  ] },
]

const selections = [{ label: 'Tout', emojis: categories.flatMap(({ emojis }) => emojis) }, ...categories]
const columns = 6

export function EmojiPicker({ id, onPick }: { id: string; onPick: (emoji: string) => void }) {
  const [category, setCategory] = useState(0)
  const [active, setActive] = useState(0)
  const select = useRef<HTMLSelectElement>(null)
  const choices = useRef<HTMLDivElement>(null)
  const { emojis } = selections[category]!
  useLayoutEffect(() => { select.current?.focus({ preventScroll: true }) }, [])

  return <div id={id} class="emoji-picker" role="group" aria-label="Ajouter un émoji">
    <select ref={select} aria-label="Catégorie d’émojis" value={category} onChange={(event) => {
      setCategory(Number(event.currentTarget.value))
      setActive(0)
      if (choices.current) choices.current.scrollTop = 0
    }}>
      {selections.map(({ label }, index) => <option key={label} value={index}>{label}</option>)}
    </select>
    <div class="emoji-choices" ref={choices} onKeyDown={(event) => {
      const offsets: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }
      const offset = offsets[event.key]
      if (offset === undefined) return
      event.preventDefault()
      const index = (active + offset + emojis.length) % emojis.length
      choices.current?.querySelectorAll('button')[index]?.focus()
    }}>
      {emojis.map(([emoji, label], index) => <button class="icon-button" key={emoji} type="button" aria-label={label}
        title={label} tabIndex={active === index ? 0 : -1} onFocus={() => setActive(index)}
        onClick={() => onPick(emoji)}>{emoji}</button>)}
    </div>
  </div>
}
