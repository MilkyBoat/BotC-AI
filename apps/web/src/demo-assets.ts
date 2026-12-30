// 原版场景与纸质圆牌定义，来自 docs/product/desktop-demo.html。
export const sceneSvg = `<svg viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#08121a"/><stop offset=".42" stop-color="#182a32"/><stop offset=".72" stop-color="#1b2c33"/><stop offset="1" stop-color="#0a1014"/></linearGradient>
        <radialGradient id="moonGlow" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#f2e5c0" stop-opacity=".5"/><stop offset=".34" stop-color="#c7c7ac" stop-opacity=".22"/><stop offset="1" stop-color="#8fa4a8" stop-opacity="0"/></radialGradient>
        <radialGradient id="moon" cx="42%" cy="38%" r="68%"><stop offset="0" stop-color="#f7efd6"/><stop offset=".58" stop-color="#d9d1b0"/><stop offset="1" stop-color="#a9a58e"/></radialGradient>
        <linearGradient id="far" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1c3038"/><stop offset="1" stop-color="#101d24"/></linearGradient>
        <linearGradient id="mid" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1d3139"/><stop offset="1" stop-color="#0c161c"/></linearGradient>
        <linearGradient id="near" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0c161b"/><stop offset="1" stop-color="#04080b"/></linearGradient>
        <linearGradient id="street" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#26343a"/><stop offset="1" stop-color="#0b1216"/></linearGradient>
        <radialGradient id="mist" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#a5b5b2" stop-opacity=".16"/><stop offset="1" stop-color="#a5b5b2" stop-opacity="0"/></radialGradient>
        <radialGradient id="warm" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#ffd07d" stop-opacity=".55"/><stop offset=".42" stop-color="#e2a450" stop-opacity=".2"/><stop offset="1" stop-color="#e2a450" stop-opacity="0"/></radialGradient>
        <filter id="blur6" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="6"/></filter>
        <filter id="blur16" x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="16"/></filter>
        <filter id="grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency=".82" numOctaves="2" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter>
        <filter id="rough" x="-5%" y="-5%" width="110%" height="110%"><feTurbulence type="fractalNoise" baseFrequency=".018" numOctaves="3" seed="4" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="4" xChannelSelector="R" yChannelSelector="G"/></filter>
      </defs>
      <rect width="1600" height="1000" fill="url(#sky)"/>
      <circle cx="272" cy="158" r="188" fill="url(#moonGlow)"/>
      <circle cx="272" cy="158" r="94" fill="url(#moon)"/>
      <g fill="#898e82" opacity=".22" filter="url(#blur6)"><ellipse cx="238" cy="132" rx="30" ry="18"/><ellipse cx="308" cy="174" rx="36" ry="22"/><ellipse cx="258" cy="196" rx="24" ry="14"/><ellipse cx="300" cy="112" rx="16" ry="12"/></g>
      <g fill="#b4bdbb" opacity=".17" filter="url(#blur16)"><path d="M-40 210 Q160 160 350 195 T690 170 L690 270 Q430 250 220 280 T-40 265Z"/><path d="M820 130 Q1020 90 1190 142 T1610 115 L1610 230 Q1280 220 1030 250 T820 215Z"/></g>
      <!-- distant skyline -->
      <g fill="url(#far)" filter="url(#rough)">
        <path d="M0 640 L0 500 L46 475 L82 510 L104 466 L146 505 L188 424 L224 486 L270 458 L306 512 L358 486 L382 528 L420 504 L456 548 L512 506 L550 566 L606 532 L640 590 L680 556 L720 610 L720 720 L0 720Z"/>
        <path d="M880 720 L920 604 L956 566 L992 606 L1040 532 L1082 580 L1118 520 L1160 560 L1204 484 L1244 538 L1280 492 L1320 548 L1362 500 L1404 550 L1450 498 L1490 538 L1532 480 L1570 528 L1600 500 L1600 720Z"/>
      </g>
      <!-- far tower -->
      <g fill="#122128" stroke="#253942" stroke-width="1.2" filter="url(#rough)">
        <path d="M758 620 L764 308 L752 308 L800 116 L848 308 L836 308 L842 620Z"/>
        <rect x="772" y="250" width="56" height="72"/>
        <path d="M764 250 L800 196 L836 250Z"/>
        <path d="M768 206 L800 156 L832 206Z"/>
      </g>
      <circle cx="800" cy="285" r="21" fill="#1e3037" stroke="#9d865a" stroke-width="2" opacity=".72"/>
      <circle cx="800" cy="285" r="15" fill="none" stroke="#9d865a" stroke-width=".8" opacity=".42"/>
      <path d="M800 285 L800 272 M800 285 L811 291" stroke="#c6ae7d" stroke-width="1.6" stroke-linecap="round" opacity=".72"/>
      <!-- lit slits -->
      <g fill="#d59a4c" opacity=".74" filter="url(#blur6)"><rect x="787" y="348" width="9" height="18"/><rect x="806" y="378" width="8" height="16"/><rect x="792" y="430" width="9" height="20"/></g>
      <g fill="#e4b468"><rect x="787" y="348" width="7" height="15" opacity=".8"/><rect x="807" y="378" width="6" height="13" opacity=".62"/><rect x="793" y="430" width="7" height="16" opacity=".58"/></g>
      <!-- mid houses left -->
      <g fill="url(#mid)" stroke="#263a42" stroke-width="1.3" filter="url(#rough)">
        <path d="M44 760 L44 590 L96 548 L162 566 L202 522 L268 570 L286 604 L286 760Z"/>
        <path d="M174 760 L174 516 L244 440 L316 512 L344 508 L344 760Z"/>
        <path d="M318 760 L318 610 L374 570 L430 610 L470 588 L512 630 L512 760Z"/>
        <path d="M466 760 L466 572 L518 518 L572 572 L572 760Z"/>
      </g>
      <!-- mid houses right -->
      <g fill="url(#mid)" stroke="#263a42" stroke-width="1.3" filter="url(#rough)">
        <path d="M1062 760 L1062 552 L1118 488 L1180 552 L1180 760Z"/>
        <path d="M1152 760 L1152 516 L1218 448 L1290 516 L1334 506 L1372 552 L1372 760Z"/>
        <path d="M1318 760 L1318 606 L1372 548 L1434 604 L1474 574 L1538 622 L1538 760Z"/>
        <path d="M1488 760 L1488 570 L1552 504 L1610 560 L1610 760Z"/>
      </g>
      <!-- timber details -->
      <g fill="none" stroke="#354850" stroke-width="2" opacity=".28">
        <path d="M218 520 L218 700 M284 520 L284 700 M218 580 L284 580 M218 640 L284 640"/>
        <path d="M1196 530 L1196 700 M1262 530 L1262 700 M1196 590 L1262 590 M1196 646 L1262 646"/>
        <path d="M352 620 L352 700 M414 620 L414 700 M352 662 L414 662"/>
        <path d="M1094 566 L1094 700 M1148 566 L1148 700 M1094 622 L1148 622"/>
      </g>
      <!-- glowing windows and lanterns -->
      <g filter="url(#blur16)" opacity=".85"><circle cx="238" cy="600" r="54" fill="url(#warm)"/><circle cx="338" cy="652" r="42" fill="url(#warm)"/><circle cx="520" cy="628" r="52" fill="url(#warm)"/><circle cx="1118" cy="612" r="48" fill="url(#warm)"/><circle cx="1254" cy="570" r="56" fill="url(#warm)"/><circle cx="1436" cy="660" r="46" fill="url(#warm)"/><circle cx="1548" cy="606" r="42" fill="url(#warm)"/></g>
      <g fill="#e7b363">
        <rect x="230" y="586" width="16" height="24" opacity=".82"/><rect x="334" y="640" width="10" height="17" opacity=".68"/><rect x="510" y="610" width="16" height="22" opacity=".78"/><rect x="1110" y="600" width="14" height="22" opacity=".76"/><rect x="1248" y="550" width="17" height="25" opacity=".86"/><rect x="1430" y="648" width="12" height="20" opacity=".7"/><rect x="1544" y="590" width="12" height="22" opacity=".7"/>
      </g>
      <g stroke="#3a2c20" stroke-width="1.5"><path d="M238 586v24 M230 598h16 M518 610v22 M510 621h16 M1256 550v25 M1248 563h17"/></g>
      <!-- warm lanterns in street -->
      <g filter="url(#blur16)" opacity=".9"><circle cx="630" cy="590" r="38" fill="url(#warm)"/><circle cx="960" cy="606" r="36" fill="url(#warm)"/><circle cx="704" cy="544" r="26" fill="url(#warm)"/><circle cx="886" cy="566" r="26" fill="url(#warm)"/></g>
      <g fill="#ffd184"><circle cx="630" cy="590" r="4.5"/><circle cx="960" cy="606" r="4"/><circle cx="704" cy="544" r="3.2"/><circle cx="886" cy="566" r="3"/></g>
      <!-- street -->
      <path d="M690 650 Q760 610 838 650 Q930 720 1030 1000 L540 1000 Q640 730 690 650Z" fill="url(#street)" opacity=".86"/>
      <g fill="none" stroke="#536065" stroke-width="1" opacity=".14"><path d="M700 710 Q770 686 850 712 M660 790 Q790 748 930 796 M620 880 Q800 820 990 890 M590 960 Q800 890 1040 970"/><path d="M760 660 Q720 790 670 990 M840 660 Q890 790 940 990"/></g>
      <!-- foreground roofs -->
      <g fill="url(#near)" filter="url(#rough)">
        <path d="M0 1000 L0 730 L120 676 L236 724 L310 694 L430 772 L540 744 L620 806 L650 1000Z"/>
        <path d="M1600 1000 L1600 710 L1490 650 L1360 706 L1262 684 L1172 760 L1060 738 L984 820 L952 1000Z"/>
      </g>
      <g fill="#05090c"><path d="M0 1000 L0 884 L180 812 L324 884 L392 862 L530 962 L580 1000Z"/><path d="M1600 1000 L1600 870 L1450 814 L1320 882 L1240 860 L1108 968 L1046 1000Z"/></g>
      <!-- mist -->
      <g opacity=".72" filter="url(#blur16)"><ellipse cx="500" cy="718" rx="520" ry="44" fill="url(#mist)"/><ellipse cx="1130" cy="690" rx="500" ry="40" fill="url(#mist)"/><ellipse cx="800" cy="842" rx="620" ry="55" fill="url(#mist)"/></g>
      <rect width="1600" height="1000" filter="url(#grain)" opacity=".055" style="mix-blend-mode:overlay"/>
      <rect width="1600" height="1000" fill="none" stroke="#000" stroke-opacity=".5" stroke-width="50"/>
    </svg>`

export const defsSvg = `<svg width="0" height="0" style="position:absolute;pointer-events:none" aria-hidden="true">
  <defs>
    <radialGradient id="parch" cx="42%" cy="36%" r="70%"><stop offset="0" stop-color="#f5ecd5"/><stop offset=".52" stop-color="#ddcaa4"/><stop offset=".84" stop-color="#b79a70"/><stop offset="1" stop-color="#876b48"/></radialGradient>
    <radialGradient id="parchShade" cx="50%" cy="50%" r="55%"><stop offset=".62" stop-color="#5e452a" stop-opacity="0"/><stop offset="1" stop-color="#4c3620" stop-opacity=".45"/></radialGradient>
    <filter id="paperRough" x="-12%" y="-12%" width="124%" height="124%"><feTurbulence type="fractalNoise" baseFrequency=".07" numOctaves="3" seed="6" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="3.6" xChannelSelector="R" yChannelSelector="G"/></filter>
    <filter id="paperMottle" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency=".04" numOctaves="4" seed="9" result="n"/><feColorMatrix in="n" type="matrix" values="0 0 0 0 .33  0 0 0 0 .25  0 0 0 0 .15  0 0 0 .8 -.2" result="m"/><feComposite in="m" in2="SourceAlpha" operator="in"/></filter>
    <symbol id="disc" viewBox="0 0 120 120">
      <circle cx="60" cy="60" r="56.3" fill="url(#parch)" stroke="#4a3522" stroke-width="1.8" filter="url(#paperRough)"/>
      <circle cx="60" cy="60" r="55.5" fill="#000" filter="url(#paperMottle)" opacity=".38"/>
      <circle cx="60" cy="60" r="56" fill="url(#parchShade)"/>
      <circle cx="60" cy="60" r="50" fill="none" stroke="#6f5738" stroke-width="1.1" opacity=".58"/>
      <circle cx="60" cy="60" r="46.5" fill="none" stroke="#7c6544" stroke-width=".8" stroke-dasharray="1.3 3" opacity=".7"/>
      <g fill="none" stroke="#6a5335" stroke-width=".9" opacity=".34">
        <circle cx="60" cy="60" r="40"/>
        <path d="M60 20 L63 56 L100 60 L63 64 L60 100 L57 64 L20 60 L57 56 Z"/>
        <path d="M31.7 31.7 L54.5 54.5 M88.3 31.7 L65.5 54.5 M88.3 88.3 L65.5 65.5 M31.7 88.3 L54.5 65.5"/>
      </g>
    </symbol>
  </defs>
</svg>`
