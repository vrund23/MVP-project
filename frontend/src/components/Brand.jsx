import { useState } from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import ganache from '../assets/ganache.webp';
import bonbons from '../assets/bonbons.webp';
import hamper from '../assets/hamper.webp';

export const collections = {
  cakes: { image: ganache, title: 'Signature', noun: 'Cakes', alt: 'Layers of chocolate sponge and ganache topped with chocolate curls' },
  chocolates: { image: bonbons, title: 'Artisan', noun: 'Chocolates', alt: 'Hand-finished pralines and chocolate bonbons' },
  hampers: { image: hamper, title: 'Gift', noun: 'Hampers', alt: 'A ribbon-wrapped assortment of treats' },
};

export function Brand() {
  return <span className="brand" role="img" aria-label="M Chocolates & Cakes">
    <svg width="62" height="58" viewBox="0 0 62 58" fill="none" aria-hidden="true">
      <path fill="currentColor" d="M3 51c6-.5 7-2 8-9l5-26c-1-3-3-4-7-4v-1h13l12 31 15-31h10v1c-5 0-6 2-6 6l2 26c.4 6 2 6 7 7v1H42v-1c6-.5 7-2 7-7l-2-24-15 32h-1L18 19l-4 24c-1 6 0 7 7 8v1H3z"/>
      <path fill="currentColor" d="M34 20C31 7 38 3 47 1c-2 8-4 13-10 15 1-4 3-7 6-10-5 4-7 9-9 14ZM32 17c-7-1-10-7-10-13 6 2 11 5 10 11l-6-7 6 9Z"/>
    </svg>
    <span>Chocolates <i>&amp;</i> Cakes</span>
  </span>;
}

export function PolicyLinks() {
  return (
    <nav className="policy-links" aria-label="Store policies">
      <a href="/privacy.html" target="_blank" rel="noopener" aria-label="Privacy Policy (opens in a new tab)">Privacy Policy</a>
      <a href="/terms.html" target="_blank" rel="noopener" aria-label="Terms of Service (opens in a new tab)">Terms of Service</a>
    </nav>
  );
}

export function Ornament() {
  return <span className="ornament" aria-hidden="true">
    <svg viewBox="0 0 48 40" width="47" height="39" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M23 13C13 7 8 14 5 23L2 34c7 1 18 0 23-6s5-12-2-15Z M23 13C11 13 9 26 2 34m21-21C22 25 11 29 2 34m21-21C17 16 9 28 2 34m21-21C32 30 8 32 2 34M23 13c4-4 5-7 10-9M26 10C34 5 41 13 46 20c-9 0-16-1-20-10Zm0 0 15 8M25 11C23 2 17 3 12 2c3 5 7 8 13 9Z" />
    </svg>
  </span>;
}

const slides = Object.values(collections);
export function Showcase() {
  const [index, setIndex] = useState(0);
  const slide = slides[index];
  const move = step => setIndex(i => (i + step + slides.length) % slides.length);
  return <aside className="showcase" aria-label="Our collections">
    <img key={index} src={slide.image} fetchPriority="high" alt={slide.alt} />
    <Brand />
    <div className="slide-caption">
      <div className="kicker">The collection</div>
      <div aria-live="polite" aria-atomic="true"><p key={index}>{slide.title} <em>{slide.noun}</em></p></div>
      <div className="slide-controls">
        <div className="slide-index">
          {slides.map((item, i) => <button key={item.noun} type="button" onClick={() => setIndex(i)}
            aria-label={'Show ' + item.noun} aria-current={i === index} />)}
        </div>
        <button type="button" aria-label="Previous collection" onClick={() => move(-1)}><ArrowLeft /></button>
        <button type="button" aria-label="Next collection" onClick={() => move(1)}><ArrowRight /></button>
      </div>
    </div>
  </aside>;
}
