'use strict';

// ===========================================================================
// BİLDİRİMLER (Firebase Cloud Messaging)
// - Oyuncunun seçtiği dilde (push_tokens/{uid}.lang) gönderilir.
// - Günde en fazla 2 bildirim, aralarında en az 3 saat, oyuncunun yerel
//   saatiyle 22:00–09:00 arası sessiz.
// - Tetikleyiciler: lig sıralamasında biri oyuncuyu geçince ve her akşam
//   (yerel 19:00–20:00) günlük hediye hatırlatması (pazartesi: yeni lig haftası).
// ===========================================================================

const MAX_PER_DAY = 2;
const MIN_GAP_MS = 3 * 60 * 60 * 1000;
const LEAGUE_GAP_MS = 6 * 60 * 60 * 1000;
const RECENTLY_ACTIVE_MS = 2 * 60 * 60 * 1000;
const QUIET_START_HOUR = 22;
const QUIET_END_HOUR = 9;
const DAILY_HOUR = 19;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const SWEEP_BATCH = 200;
const OVERTAKE_LIMIT = 5;

// Süreli kampanyalar: kart setini almamış oyunculara, belirtilen günlerin
// akşamında günlük hatırlatma yerine gönderilir (yerel tarihe göre).
const CAMPAIGNS = [
  {
    kind: 'winter_cards',
    skinId: 'winter',
    untilDayKey: '2027-02-28',
    weekdays: [3, 6], // çarşamba, cumartesi
  },
];

// 7 günlük giriş ödülü; dosya yoksa yalnızca bu hatırlatma kapanır.
let dailyLogin = null;
try {
  dailyLogin = require('./daily_login');
} catch (_) {
  dailyLogin = null;
}

function turkeyDayKey(nowMs) {
  return new Date(nowMs + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

const MESSAGES = {
  login_reward: {
    tr: [
      ["🎁 {day}. gün ödülün hazır!", "Bugün gir, ödülünü topla. 7. günde sandıkta 💎 elmas var!"],
      ["🔥 Serini bozma!", "{day}. gün ödülün seni bekliyor. 7 gün üst üste gir, elmasları kap! 💎"],
    ],
    en: [
      ["🎁 Your day {day} reward is ready!", "Log in today and collect it. Diamonds 💎 wait in the day 7 chest!"],
      ["🔥 Don't break your streak!", "Your day {day} reward is waiting. Log in 7 days in a row for diamonds! 💎"],
    ],
    es: [
      ["🎁 ¡Tu premio del día {day} está listo!", "Entra hoy y recógelo. ¡El cofre del día 7 trae diamantes 💎!"],
      ["🔥 ¡No rompas tu racha!", "Tu premio del día {day} te espera. ¡Entra 7 días seguidos y gana diamantes! 💎"],
    ],
    it: [
      ["🎁 Il premio del giorno {day} è pronto!", "Entra oggi e riscuotilo. Il forziere del giorno 7 ha diamanti 💎!"],
      ["🔥 Non interrompere la serie!", "Il premio del giorno {day} ti aspetta. Entra 7 giorni di fila per i diamanti! 💎"],
    ],
    de: [
      ["🎁 Deine Tag-{day}-Belohnung ist bereit!", "Komm heute vorbei und hol sie dir. In der Truhe an Tag 7 warten Diamanten 💎!"],
      ["🔥 Reiß deine Serie nicht ab!", "Deine Belohnung für Tag {day} wartet. 7 Tage in Folge = Diamanten! 💎"],
    ],
    fr: [
      ["🎁 Ta récompense du jour {day} est prête !", "Connecte-toi aujourd'hui pour la récupérer. Le coffre du jour 7 contient des diamants 💎 !"],
      ["🔥 Ne casse pas ta série !", "Ta récompense du jour {day} t'attend. 7 jours d'affilée = des diamants ! 💎"],
    ],
    ar: [
      ["🎁 مكافأة اليوم {day} جاهزة!", "ادخل اليوم واجمعها. صندوق اليوم السابع فيه ألماس 💎!"],
      ["🔥 لا تكسر سلسلتك!", "مكافأة اليوم {day} بانتظارك. ادخل 7 أيام متتالية واربح الألماس! 💎"],
    ],
    hi: [
      ["🎁 दिन {day} का इनाम तैयार है!", "आज आइए और इनाम लीजिए। दिन 7 के चेस्ट में हीरे 💎 हैं!"],
      ["🔥 अपनी स्ट्रीक मत तोड़िए!", "दिन {day} का इनाम इंतज़ार कर रहा है। लगातार 7 दिन आइए, हीरे पाइए! 💎"],
    ],
    el: [
      ["🎁 Η ανταμοιβή της ημέρας {day} είναι έτοιμη!", "Μπες σήμερα και πάρ' την. Στο σεντούκι της 7ης μέρας έχει διαμάντια 💎!"],
      ["🔥 Μη χάσεις το σερί σου!", "Η ανταμοιβή της ημέρας {day} σε περιμένει. 7 μέρες στη σειρά = διαμάντια! 💎"],
    ],
    pl: [
      ["🎁 Nagroda za dzień {day} czeka!", "Wejdź dziś i ją odbierz. W skrzyni 7. dnia są diamenty 💎!"],
      ["🔥 Nie przerywaj serii!", "Nagroda za dzień {day} czeka. Wejdź 7 dni z rzędu po diamenty! 💎"],
    ],
    pt: [
      ["🎁 Seu prêmio do dia {day} está pronto!", "Entre hoje e pegue. O baú do dia 7 tem diamantes 💎!"],
      ["🔥 Não quebre sua sequência!", "Seu prêmio do dia {day} está esperando. Entre 7 dias seguidos e ganhe diamantes! 💎"],
    ],
    ru: [
      ["🎁 Награда за {day}-й день готова!", "Заходи сегодня и забирай. В сундуке 7-го дня — алмазы 💎!"],
      ["🔥 Не прерывай серию!", "Награда за {day}-й день ждёт. Заходи 7 дней подряд — получишь алмазы! 💎"],
    ],
  },
  league_overtaken: {
    tr: [
      ['📉 {name} seni geçti!', 'Ligde bir basamak düştün. Hemen bir maç yap, yerini geri al! 🔥'],
      ['⚔️ Sıralaman tehlikede!', '{name} seni solladı. Rövanş zamanı, kartlarını hazırla! 🃏'],
      ['👀 {name} tahtına göz dikti!', 'Ligdeki yerin kaydı. Bir galibiyetle zirveye geri dön! 🏆'],
    ],
    en: [
      ['📉 {name} just passed you!', 'You slipped down the league. Play a match and take your spot back! 🔥'],
      ['⚔️ Your rank is under attack!', '{name} overtook you. Revenge time, get your cards ready! 🃏'],
      ['👀 {name} is eyeing your throne!', 'Your league spot slipped. One win puts you back on top! 🏆'],
    ],
    es: [
      ['📉 ¡{name} te ha superado!', 'Bajaste en la liga. ¡Juega una partida y recupera tu puesto! 🔥'],
      ['⚔️ ¡Tu puesto está en peligro!', '{name} te adelantó. ¡Hora de la revancha, prepara tus cartas! 🃏'],
      ['👀 ¡{name} va a por tu trono!', 'Perdiste tu sitio en la liga. ¡Una victoria y vuelves arriba! 🏆'],
    ],
    it: [
      ['📉 {name} ti ha superato!', 'Sei sceso in classifica. Gioca una partita e riprenditi il posto! 🔥'],
      ['⚔️ La tua posizione è a rischio!', '{name} ti ha sorpassato. È l\'ora della rivincita, prepara le carte! 🃏'],
      ['👀 {name} punta al tuo trono!', 'Hai perso terreno in lega. Una vittoria e torni in cima! 🏆'],
    ],
    de: [
      ['📉 {name} hat dich überholt!', 'Du bist in der Liga abgerutscht. Spiel eine Runde und hol dir deinen Platz zurück! 🔥'],
      ['⚔️ Dein Rang ist in Gefahr!', '{name} ist an dir vorbeigezogen. Zeit für Revanche, Karten bereit! 🃏'],
      ['👀 {name} will deinen Thron!', 'Dein Ligaplatz ist weg. Ein Sieg bringt dich zurück nach oben! 🏆'],
    ],
    fr: [
      ['📉 {name} t\'a dépassé !', 'Tu as reculé dans la ligue. Joue une partie et reprends ta place ! 🔥'],
      ['⚔️ Ton classement est menacé !', '{name} t\'a doublé. C\'est l\'heure de la revanche, prépare tes cartes ! 🃏'],
      ['👀 {name} vise ton trône !', 'Tu as perdu ta place dans la ligue. Une victoire et tu remontes ! 🏆'],
    ],
    ar: [
      ['📉 {name} تجاوزك!', 'تراجعت في الدوري. العب مباراة واستعد مكانك! 🔥'],
      ['⚔️ ترتيبك في خطر!', '{name} سبقك. حان وقت الثأر، جهّز أوراقك! 🃏'],
      ['👀 {name} يطمع في عرشك!', 'فقدت مركزك في الدوري. فوز واحد يعيدك إلى القمة! 🏆'],
    ],
    hi: [
      ['📉 {name} आपसे आगे निकल गया!', 'आप लीग में नीचे खिसक गए। एक मैच खेलें और अपनी जगह वापस लें! 🔥'],
      ['⚔️ आपकी रैंक खतरे में है!', '{name} ने आपको पीछे छोड़ दिया। बदला लेने का समय, कार्ड तैयार करें! 🃏'],
      ['👀 {name} की नज़र आपके ताज पर है!', 'लीग में आपकी जगह खिसक गई। एक जीत और आप फिर टॉप पर! 🏆'],
    ],
    el: [
      ['📉 Ο/Η {name} σε προσπέρασε!', 'Έπεσες στο πρωτάθλημα. Παίξε ένα παιχνίδι και πάρε πίσω τη θέση σου! 🔥'],
      ['⚔️ Η κατάταξή σου κινδυνεύει!', 'Ο/Η {name} σε ξεπέρασε. Ώρα για ρεβάνς, ετοίμασε τα φύλλα σου! 🃏'],
      ['👀 Ο/Η {name} θέλει τον θρόνο σου!', 'Έχασες τη θέση σου. Μία νίκη και επιστρέφεις στην κορυφή! 🏆'],
    ],
    pl: [
      ['📉 {name} cię wyprzedza!', 'Spadasz w lidze. Zagraj mecz i odzyskaj swoje miejsce! 🔥'],
      ['⚔️ Twoja pozycja jest zagrożona!', '{name} cię wyprzedza. Czas na rewanż, szykuj karty! 🃏'],
      ['👀 {name} chce twojego tronu!', 'Twoje miejsce w lidze się wymyka. Jedna wygrana i wracasz na szczyt! 🏆'],
    ],
    pt: [
      ['📉 {name} passou você!', 'Você caiu na liga. Jogue uma partida e recupere seu lugar! 🔥'],
      ['⚔️ Sua posição está em perigo!', '{name} ultrapassou você. Hora da revanche, prepare suas cartas! 🃏'],
      ['👀 {name} está de olho no seu trono!', 'Você perdeu sua posição na liga. Uma vitória e você volta ao topo! 🏆'],
    ],
    ru: [
      ['📉 {name} обогнал(а) тебя!', 'Ты опустился в лиге. Сыграй матч и верни своё место! 🔥'],
      ['⚔️ Твоё место под угрозой!', '{name} обошёл(ла) тебя. Время реванша, готовь карты! 🃏'],
      ['👀 {name} метит на твой трон!', 'Твоя позиция в лиге упала. Одна победа вернёт тебя наверх! 🏆'],
    ],
  },
  daily_gift: {
    tr: [
      ['🎁 Hediyelerin seni bekliyor!', 'Günlük sandık ve bedava altınlar hazır. Gel, topla! 💰'],
      ['💰 Altın yağmuru başladı!', 'Bugünkü ödüllerin hazır. Bir dokunuşla al, masaya otur! 🃏'],
      ['🃏 Kartlar karıldı, masa hazır!', 'Günlük hediyen seni bekliyor. Kaçırma! 🎁'],
    ],
    en: [
      ['🎁 Your gifts are waiting!', 'Your daily chest and free gold are ready. Come grab them! 💰'],
      ['💰 It\'s raining gold!', 'Today\'s rewards are ready. Tap to collect and take a seat! 🃏'],
      ['🃏 Cards shuffled, table ready!', 'Your daily gift is waiting. Don\'t miss it! 🎁'],
    ],
    es: [
      ['🎁 ¡Tus regalos te esperan!', 'Tu cofre diario y el oro gratis están listos. ¡Ven a por ellos! 💰'],
      ['💰 ¡Lluvia de oro!', 'Las recompensas de hoy están listas. ¡Recógelas y siéntate a jugar! 🃏'],
      ['🃏 ¡Cartas barajadas, mesa lista!', 'Tu regalo diario te espera. ¡No te lo pierdas! 🎁'],
    ],
    it: [
      ['🎁 I tuoi regali ti aspettano!', 'Il forziere giornaliero e l\'oro gratis sono pronti. Vieni a prenderli! 💰'],
      ['💰 Pioggia d\'oro!', 'Le ricompense di oggi sono pronte. Riscuotile e siediti al tavolo! 🃏'],
      ['🃏 Carte mescolate, tavolo pronto!', 'Il tuo regalo giornaliero ti aspetta. Non perderlo! 🎁'],
    ],
    de: [
      ['🎁 Deine Geschenke warten!', 'Deine Tagestruhe und Gratis-Gold sind bereit. Hol sie dir! 💰'],
      ['💰 Es regnet Gold!', 'Die Belohnungen von heute sind bereit. Abholen und ab an den Tisch! 🃏'],
      ['🃏 Karten gemischt, Tisch bereit!', 'Dein Tagesgeschenk wartet. Nicht verpassen! 🎁'],
    ],
    fr: [
      ['🎁 Tes cadeaux t\'attendent !', 'Ton coffre quotidien et ton or gratuit sont prêts. Viens les récupérer ! 💰'],
      ['💰 Pluie d\'or !', 'Les récompenses du jour sont prêtes. Récupère-les et installe-toi ! 🃏'],
      ['🃏 Cartes mélangées, table prête !', 'Ton cadeau du jour t\'attend. Ne le rate pas ! 🎁'],
    ],
    ar: [
      ['🎁 هداياك بانتظارك!', 'صندوقك اليومي والذهب المجاني جاهزان. تعال واجمعها! 💰'],
      ['💰 مطر من الذهب!', 'مكافآت اليوم جاهزة. اجمعها واجلس إلى الطاولة! 🃏'],
      ['🃏 الأوراق مخلوطة والطاولة جاهزة!', 'هديتك اليومية بانتظارك. لا تفوّتها! 🎁'],
    ],
    hi: [
      ['🎁 आपके तोहफ़े इंतज़ार कर रहे हैं!', 'आपका डेली चेस्ट और फ्री गोल्ड तैयार है। आकर ले लीजिए! 💰'],
      ['💰 सोने की बारिश!', 'आज के इनाम तैयार हैं। लीजिए और टेबल पर बैठिए! 🃏'],
      ['🃏 कार्ड फेंटे गए, टेबल तैयार!', 'आपका डेली गिफ्ट इंतज़ार कर रहा है। चूकिए मत! 🎁'],
    ],
    el: [
      ['🎁 Τα δώρα σου σε περιμένουν!', 'Το ημερήσιο σεντούκι και το δωρεάν χρυσό είναι έτοιμα. Έλα να τα πάρεις! 💰'],
      ['💰 Βρέχει χρυσό!', 'Οι σημερινές ανταμοιβές είναι έτοιμες. Πάρ\' τες και κάτσε στο τραπέζι! 🃏'],
      ['🃏 Τα φύλλα ανακατεύτηκαν!', 'Το ημερήσιο δώρο σου σε περιμένει. Μην το χάσεις! 🎁'],
    ],
    pl: [
      ['🎁 Prezenty na ciebie czekają!', 'Dzienna skrzynia i darmowe złoto są gotowe. Odbierz je! 💰'],
      ['💰 Deszcz złota!', 'Dzisiejsze nagrody są gotowe. Odbierz i siadaj do stołu! 🃏'],
      ['🃏 Karty potasowane, stół gotowy!', 'Twój dzienny prezent czeka. Nie przegap! 🎁'],
    ],
    pt: [
      ['🎁 Seus presentes estão esperando!', 'Seu baú diário e o ouro grátis estão prontos. Venha pegar! 💰'],
      ['💰 Chuva de ouro!', 'As recompensas de hoje estão prontas. Pegue e sente-se à mesa! 🃏'],
      ['🃏 Cartas embaralhadas, mesa pronta!', 'Seu presente diário está esperando. Não perca! 🎁'],
    ],
    ru: [
      ['🎁 Подарки ждут тебя!', 'Ежедневный сундук и бесплатное золото готовы. Забирай! 💰'],
      ['💰 Золотой дождь!', 'Сегодняшние награды готовы. Забирай и садись за стол! 🃏'],
      ['🃏 Карты перетасованы, стол готов!', 'Твой ежедневный подарок ждёт. Не пропусти! 🎁'],
    ],
  },
  winter_cards: {
    tr: [
      ['❄️ Kış kartları seni bekliyor!', 'Karlı kış setiyle masada parla. Kampanya sadece Şubat sonuna kadar! 🃏'],
      ['⛄ Kış seti kaçmadan al!', 'Tüm kartların kışa bürünsün. Şubat bitince bu set gidiyor! ❄️'],
    ],
    en: [
      ['❄️ Winter cards are waiting for you!', 'Shine at the table with the snowy winter set. Only until the end of February! 🃏'],
      ['⛄ Grab the winter set before it melts!', 'Turn all your cards wintry. This set leaves when February ends! ❄️'],
    ],
    es: [
      ['❄️ ¡Las cartas de invierno te esperan!', 'Brilla en la mesa con el set nevado de invierno. ¡Solo hasta finales de febrero! 🃏'],
      ['⛄ ¡Consigue el set de invierno antes de que se derrita!', 'Viste todas tus cartas de invierno. ¡Este set se va cuando acabe febrero! ❄️'],
    ],
    it: [
      ['❄️ Le carte invernali ti aspettano!', 'Brilla al tavolo con il set innevato. Solo fino alla fine di febbraio! 🃏'],
      ['⛄ Prendi il set invernale prima che si sciolga!', 'Vesti tutte le tue carte d\'inverno. Il set se ne va a fine febbraio! ❄️'],
    ],
    de: [
      ['❄️ Die Winterkarten warten auf dich!', 'Glänze am Tisch mit dem verschneiten Winterset. Nur bis Ende Februar! 🃏'],
      ['⛄ Hol dir das Winterset, bevor es schmilzt!', 'Mach alle deine Karten winterlich. Ende Februar ist das Set weg! ❄️'],
    ],
    fr: [
      ['❄️ Les cartes d\'hiver t\'attendent !', 'Brille à la table avec le set enneigé. Seulement jusqu\'à fin février ! 🃏'],
      ['⛄ Prends le set d\'hiver avant qu\'il fonde !', 'Habille toutes tes cartes aux couleurs de l\'hiver. Le set part fin février ! ❄️'],
    ],
    ar: [
      ['❄️ أوراق الشتاء بانتظارك!', 'تألق على الطاولة بمجموعة الشتاء الثلجية. العرض حتى نهاية فبراير فقط! 🃏'],
      ['⛄ احصل على مجموعة الشتاء قبل أن تذوب!', 'اجعل كل أوراقك شتوية. المجموعة تختفي بنهاية فبراير! ❄️'],
    ],
    hi: [
      ['❄️ विंटर कार्ड आपका इंतज़ार कर रहे हैं!', 'बर्फ़ीले विंटर सेट के साथ टेबल पर चमकें। सिर्फ़ फ़रवरी के अंत तक! 🃏'],
      ['⛄ पिघलने से पहले विंटर सेट ले लें!', 'अपने सारे कार्ड सर्दियों के रंग में रंगें। फ़रवरी खत्म होते ही यह सेट चला जाएगा! ❄️'],
    ],
    el: [
      ['❄️ Τα χειμωνιάτικα φύλλα σε περιμένουν!', 'Λάμψε στο τραπέζι με το χιονισμένο σετ. Μόνο μέχρι το τέλος Φεβρουαρίου! 🃏'],
      ['⛄ Πάρε το χειμωνιάτικο σετ πριν λιώσει!', 'Ντύσε όλα σου τα φύλλα χειμωνιάτικα. Το σετ φεύγει στο τέλος Φεβρουαρίου! ❄️'],
    ],
    pl: [
      ['❄️ Zimowe karty czekają na ciebie!', 'Zabłyśnij przy stole ze śnieżnym zestawem. Tylko do końca lutego! 🃏'],
      ['⛄ Zgarnij zimowy zestaw, zanim się roztopi!', 'Ubierz wszystkie karty w zimowe barwy. Zestaw znika z końcem lutego! ❄️'],
    ],
    pt: [
      ['❄️ As cartas de inverno estão esperando por você!', 'Brilhe na mesa com o set nevado de inverno. Só até o fim de fevereiro! 🃏'],
      ['⛄ Pegue o set de inverno antes que derreta!', 'Deixe todas as suas cartas com cara de inverno. O set vai embora no fim de fevereiro! ❄️'],
    ],
    ru: [
      ['❄️ Зимние карты ждут тебя!', 'Сияй за столом со снежным зимним набором. Только до конца февраля! 🃏'],
      ['⛄ Забери зимний набор, пока он не растаял!', 'Одень все свои карты в зимний наряд. В конце февраля набор уйдёт! ❄️'],
    ],
  },
  referral_reward: {
    tr: [
      ['🎁 +1000 altın kazandın!', 'Arkadaşın {name} davetinle Cardzy\'ye katıldı. Altınların hesabında! 🪙'],
      ['🤝 Davetin işe yaradı!', '{name} ilk maçını oynadı, sana +1000 altın geldi. Hadi harca! 🃏'],
    ],
    en: [
      ['🎁 You earned +1000 gold!', 'Your friend {name} joined Cardzy with your invite. The gold is in your account! 🪙'],
      ['🤝 Your invite worked!', '{name} played their first match, +1000 gold is yours. Go spend it! 🃏'],
    ],
    es: [
      ['🎁 ¡Ganaste +1000 de oro!', 'Tu amigo {name} se unió a Cardzy con tu invitación. ¡El oro ya está en tu cuenta! 🪙'],
      ['🤝 ¡Tu invitación funcionó!', '{name} jugó su primera partida, +1000 de oro para ti. ¡A gastarlo! 🃏'],
    ],
    it: [
      ['🎁 Hai guadagnato +1000 oro!', 'Il tuo amico {name} è entrato in Cardzy con il tuo invito. L\'oro è nel tuo account! 🪙'],
      ['🤝 Il tuo invito ha funzionato!', '{name} ha giocato la prima partita, +1000 oro per te. Spendilo! 🃏'],
    ],
    de: [
      ['🎁 Du hast +1000 Gold verdient!', 'Dein Freund {name} ist über deine Einladung zu Cardzy gekommen. Das Gold ist da! 🪙'],
      ['🤝 Deine Einladung hat geklappt!', '{name} hat das erste Spiel gespielt, +1000 Gold für dich. Los geht\'s! 🃏'],
    ],
    fr: [
      ['🎁 Tu as gagné +1000 or !', 'Ton ami {name} a rejoint Cardzy grâce à ton invitation. L\'or est sur ton compte ! 🪙'],
      ['🤝 Ton invitation a marché !', '{name} a joué son premier match, +1000 or pour toi. Fonce ! 🃏'],
    ],
    ar: [
      ['🎁 ربحت +1000 ذهب!', 'انضم صديقك {name} إلى Cardzy بدعوتك. الذهب في حسابك! 🪙'],
      ['🤝 دعوتك نجحت!', 'لعب {name} أول مباراة له، +1000 ذهب لك. هيا! 🃏'],
    ],
    hi: [
      ['🎁 आपने +1000 गोल्ड जीते!', 'आपका दोस्त {name} आपके इनवाइट से Cardzy में आया। गोल्ड आपके खाते में है! 🪙'],
      ['🤝 आपका इनवाइट काम कर गया!', '{name} ने पहला मैच खेला, +1000 गोल्ड आपके। चलो खेलें! 🃏'],
    ],
    el: [
      ['🎁 Κέρδισες +1000 χρυσό!', 'Ο φίλος σου {name} μπήκε στο Cardzy με την πρόσκλησή σου. Ο χρυσός είναι δικός σου! 🪙'],
      ['🤝 Η πρόσκλησή σου πέτυχε!', 'Ο/Η {name} έπαιξε τον πρώτο αγώνα, +1000 χρυσό για σένα! 🃏'],
    ],
    pl: [
      ['🎁 Zdobyłeś +1000 złota!', 'Twój znajomy {name} dołączył do Cardzy z Twojego zaproszenia. Złoto jest na koncie! 🪙'],
      ['🤝 Zaproszenie zadziałało!', '{name} zagrał pierwszy mecz, +1000 złota dla Ciebie. Do gry! 🃏'],
    ],
    pt: [
      ['🎁 Ganhaste +1000 de ouro!', 'O teu amigo {name} entrou no Cardzy com o teu convite. O ouro já está na tua conta! 🪙'],
      ['🤝 O teu convite resultou!', '{name} jogou a primeira partida, +1000 de ouro para ti. Bora! 🃏'],
    ],
    ru: [
      ['🎁 Ты получил +1000 золота!', 'Твой друг {name} пришёл в Cardzy по твоему приглашению. Золото уже на счету! 🪙'],
      ['🤝 Приглашение сработало!', '{name} сыграл первый матч, +1000 золота тебе. Вперёд! 🃏'],
    ],
  },
  partner_online: {
    tr: [
      ['🟢 {name} şu an oyunda!', 'Sık oynadığın rakibin çevrimiçi. Rövanş zamanı mı? 🃏'],
      ['🔥 {name} masaya oturdu!', 'Beraber çok oynadınız, şimdi tam sırası. Hemen gel! ⚔️'],
    ],
    en: [
      ['🟢 {name} is online now!', 'Your frequent rival just came online. Time for a rematch? 🃏'],
      ['🔥 {name} took a seat!', 'You two play a lot together. Jump in now! ⚔️'],
    ],
    es: [
      ['🟢 ¡{name} está en línea!', 'Tu rival habitual acaba de conectarse. ¿Revancha? 🃏'],
      ['🔥 ¡{name} se sentó a la mesa!', 'Jugáis mucho juntos. ¡Entra ya! ⚔️'],
    ],
    it: [
      ['🟢 {name} è online!', 'Il tuo rivale abituale è appena entrato. Rivincita? 🃏'],
      ['🔥 {name} si è seduto al tavolo!', 'Giocate spesso insieme. Entra subito! ⚔️'],
    ],
    de: [
      ['🟢 {name} ist jetzt online!', 'Dein häufiger Gegner ist gerade da. Zeit für eine Revanche? 🃏'],
      ['🔥 {name} sitzt am Tisch!', 'Ihr spielt oft zusammen. Komm jetzt rein! ⚔️'],
    ],
    fr: [
      ['🟢 {name} est en ligne !', 'Ton rival habituel vient de se connecter. Une revanche ? 🃏'],
      ['🔥 {name} est à table !', 'Vous jouez souvent ensemble. Viens vite ! ⚔️'],
    ],
    ar: [
      ['🟢 {name} متصل الآن!', 'منافسك المعتاد دخل اللعبة. وقت الثأر؟ 🃏'],
      ['🔥 {name} جلس على الطاولة!', 'تلعبان معًا كثيرًا. ادخل الآن! ⚔️'],
    ],
    hi: [
      ['🟢 {name} अभी ऑनलाइन है!', 'आपका अक्सर वाला प्रतिद्वंद्वी आ गया। बदला लेने का समय? 🃏'],
      ['🔥 {name} टेबल पर आ गया!', 'आप दोनों साथ बहुत खेलते हैं। अभी आइए! ⚔️'],
    ],
    el: [
      ['🟢 Ο/Η {name} είναι online!', 'Ο συχνός αντίπαλός σου μόλις μπήκε. Ώρα για ρεβάνς; 🃏'],
      ['🔥 Ο/Η {name} κάθισε στο τραπέζι!', 'Παίζετε συχνά μαζί. Μπες τώρα! ⚔️'],
    ],
    pl: [
      ['🟢 {name} jest online!', 'Twój częsty rywal właśnie wszedł. Czas na rewanż? 🃏'],
      ['🔥 {name} siadł do stołu!', 'Często gracie razem. Wskakuj teraz! ⚔️'],
    ],
    pt: [
      ['🟢 {name} está online!', 'O teu rival habitual acabou de entrar. Desforra? 🃏'],
      ['🔥 {name} sentou-se à mesa!', 'Jogam muito juntos. Entra já! ⚔️'],
    ],
    ru: [
      ['🟢 {name} сейчас в игре!', 'Твой частый соперник онлайн. Время реванша? 🃏'],
      ['🔥 {name} сел за стол!', 'Вы часто играете вместе. Заходи сейчас! ⚔️'],
    ],
  },
  league_week: {
    tr: [
      ['🏆 Yeni lig haftası başladı!', 'Geçen haftanın sonucunu gör ve bu hafta zirveye ilk sen çık! 🚀'],
      ['🏆 Lig yeniden başladı!', 'Yeni hafta, yeni şans. Kartlarını hazırla, liderliği kap! 💎'],
    ],
    en: [
      ['🏆 A new league week has begun!', 'See how you finished last week and race to the top first! 🚀'],
      ['🏆 The league is back on!', 'New week, new chance. Get your cards ready and grab the lead! 💎'],
    ],
    es: [
      ['🏆 ¡Empieza una nueva semana de liga!', 'Mira cómo terminaste la semana pasada y llega primero a la cima! 🚀'],
      ['🏆 ¡La liga vuelve a empezar!', 'Nueva semana, nueva oportunidad. ¡Prepara tus cartas y toma el liderato! 💎'],
    ],
    it: [
      ['🏆 È iniziata una nuova settimana di lega!', 'Guarda come hai chiuso la scorsa settimana e arriva primo in cima! 🚀'],
      ['🏆 La lega ricomincia!', 'Nuova settimana, nuova occasione. Prepara le carte e prendi il comando! 💎'],
    ],
    de: [
      ['🏆 Eine neue Ligawoche hat begonnen!', 'Sieh dir dein Ergebnis der letzten Woche an und sei als Erster ganz oben! 🚀'],
      ['🏆 Die Liga startet neu!', 'Neue Woche, neue Chance. Karten bereit und ab an die Spitze! 💎'],
    ],
    fr: [
      ['🏆 Une nouvelle semaine de ligue commence !', 'Découvre ton résultat de la semaine dernière et grimpe le premier au sommet ! 🚀'],
      ['🏆 La ligue redémarre !', 'Nouvelle semaine, nouvelle chance. Prépare tes cartes et prends la tête ! 💎'],
    ],
    ar: [
      ['🏆 بدأ أسبوع جديد في الدوري!', 'شاهد نتيجتك في الأسبوع الماضي وكن أول من يصل إلى القمة! 🚀'],
      ['🏆 الدوري يبدأ من جديد!', 'أسبوع جديد وفرصة جديدة. جهّز أوراقك وانتزع الصدارة! 💎'],
    ],
    hi: [
      ['🏆 नया लीग हफ़्ता शुरू हो गया!', 'पिछले हफ़्ते का नतीजा देखें और सबसे पहले टॉप पर पहुँचें! 🚀'],
      ['🏆 लीग फिर से शुरू!', 'नया हफ़्ता, नया मौका। कार्ड तैयार करें और बढ़त बनाएँ! 💎'],
    ],
    el: [
      ['🏆 Ξεκίνησε νέα εβδομάδα πρωταθλήματος!', 'Δες πώς τερμάτισες την προηγούμενη εβδομάδα και φτάσε πρώτος στην κορυφή! 🚀'],
      ['🏆 Το πρωτάθλημα ξεκινά ξανά!', 'Νέα εβδομάδα, νέα ευκαιρία. Ετοίμασε τα φύλλα σου και πάρε την πρωτιά! 💎'],
    ],
    pl: [
      ['🏆 Ruszył nowy tydzień ligi!', 'Zobacz wynik z zeszłego tygodnia i bądź pierwszy na szczycie! 🚀'],
      ['🏆 Liga startuje od nowa!', 'Nowy tydzień, nowa szansa. Szykuj karty i obejmij prowadzenie! 💎'],
    ],
    pt: [
      ['🏆 Começou uma nova semana de liga!', 'Veja como você terminou a semana passada e chegue primeiro ao topo! 🚀'],
      ['🏆 A liga recomeçou!', 'Nova semana, nova chance. Prepare suas cartas e assuma a liderança! 💎'],
    ],
    ru: [
      ['🏆 Началась новая неделя лиги!', 'Посмотри итоги прошлой недели и первым поднимись на вершину! 🚀'],
      ['🏆 Лига стартует заново!', 'Новая неделя, новый шанс. Готовь карты и выходи в лидеры! 💎'],
    ],
  },
};

function toMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return Number(value) || 0;
}

function clampTz(tzOffsetMin) {
  const tz = Math.round(Number(tzOffsetMin) || 0);
  return Math.max(-840, Math.min(840, tz));
}

function localParts(nowMs, tzOffsetMin) {
  const d = new Date(nowMs + clampTz(tzOffsetMin) * 60000);
  return {
    dayKey: d.toISOString().slice(0, 10),
    hour: d.getUTCHours(),
    weekday: d.getUTCDay(), // 0 = pazar, 1 = pazartesi
  };
}

function isQuietHour(hour) {
  return hour >= QUIET_START_HOUR || hour < QUIET_END_HOUR;
}

function canSend(state = {}, nowMs = Date.now(), kind = 'daily_gift') {
  if (!state.token) return { ok: false, reason: 'no_token' };
  const { dayKey, hour } = localParts(nowMs, state.tzOffsetMin);
  if (isQuietHour(hour)) return { ok: false, reason: 'quiet_hours' };
  const sentToday = state.sentDay === dayKey ? Number(state.sentCount) || 0 : 0;
  if (sentToday >= MAX_PER_DAY) return { ok: false, reason: 'daily_limit' };
  if (nowMs - toMillis(state.lastSentAt) < MIN_GAP_MS) {
    return { ok: false, reason: 'min_gap' };
  }
  if (kind === 'league_overtaken' && nowMs - toMillis(state.lastLeagueAt) < LEAGUE_GAP_MS) {
    return { ok: false, reason: 'league_gap' };
  }
  return { ok: true, reason: 'ok', dayKey, sentToday };
}

function hashString(text) {
  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

/** Bir sonraki yerel 19:xx anı (dakika oyuncuya göre sabit, 0–59). */
function nextDailyAtMs(nowMs, tzOffsetMin, uid = '') {
  const tzMs = clampTz(tzOffsetMin) * 60000;
  const local = new Date(nowMs + tzMs);
  const minute = hashString(uid) % 60;
  let target = Date.UTC(
    local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(),
    DAILY_HOUR, minute, 0,
  ) - tzMs;
  if (target <= nowMs + 60 * 60 * 1000) target += 24 * 60 * 60 * 1000;
  return target;
}

function buildMessage(kind, lang, vars = {}, seed = Date.now()) {
  const byLang = MESSAGES[kind];
  if (!byLang) return null;
  const variants = byLang[lang] || byLang.en;
  const [title, body] = variants[Math.abs(Math.floor(seed)) % variants.length];
  const name = String(vars.name || '').slice(0, 16) || 'Cardzy';
  const day = String(Math.floor(Number(vars.day) || 1));
  const fill = (text) => text.replace(/\{name\}/g, name).replace(/\{day\}/g, day);
  return { title: fill(title), body: fill(body) };
}

/** O gün için geçerli kampanya (yoksa null). */
function activeCampaign(dayKey, weekday, campaigns = CAMPAIGNS) {
  return campaigns.find(
    (c) => dayKey <= c.untilDayKey && c.weekdays.includes(weekday),
  ) || null;
}

function createPushNotifier({
  getDb,
  getMessaging,
  isOnline = () => false,
  ownsCardSkin = null,
  Timestamp,
  FieldValue,
  logger = console,
}) {
  let sweepRunning = false;
  let timer = null;

  async function loadUserData(uid) {
    const db = getDb();
    if (!db) return null;
    try {
      const index = await db.collection('_player_index').doc(uid).get();
      const playerId = index.data()?.playerId;
      if (!playerId) return null;
      const user = await db.collection('users').doc(playerId).get();
      return user.data() || null;
    } catch (_) {
      return null;
    }
  }

  // Oyuncu kart setine sahip mi? (Bilinmiyorsa true: kampanya gönderilmez.)
  async function playerOwnsCardSkin(uid, skinId, userData) {
    if (ownsCardSkin) return ownsCardSkin(uid, skinId);
    const data = userData === undefined ? await loadUserData(uid) : userData;
    if (!data) return true;
    const owned = data.purchasedCardSkins;
    return Array.isArray(owned) && owned.includes(skinId);
  }

  // Bugünkü giriş ödülü alınmadıysa { day } döner.
  function pendingLoginReward(userData, nowMs) {
    if (!dailyLogin || !userData) return null;
    const status = dailyLogin.loginStatus(userData, turkeyDayKey(nowMs));
    return status.claimedToday ? null : { day: status.nextDay };
  }

  async function sendToUid(uid, kind, vars = {}, nowMs = Date.now()) {
    const db = getDb();
    const messaging = getMessaging();
    if (!db || !messaging || !uid) return { sent: false, reason: 'unavailable' };
    const ref = db.collection('push_tokens').doc(uid);

    const reserved = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { ok: false, reason: 'no_doc' };
      const data = snap.data() || {};
      const decision = canSend(data, nowMs, kind);
      if (!decision.ok) return decision;
      const updates = {
        sentDay: decision.dayKey,
        sentCount: decision.sentToday + 1,
        lastSentAt: Timestamp.fromMillis(nowMs),
        lastKind: kind,
      };
      if (kind === 'league_overtaken') updates.lastLeagueAt = Timestamp.fromMillis(nowMs);
      tx.update(ref, updates);
      return { ok: true, token: data.token, lang: data.lang };
    });
    if (!reserved.ok) return { sent: false, reason: reserved.reason };

    const message = buildMessage(kind, reserved.lang, vars, nowMs / 1000 + hashString(uid));
    try {
      await messaging.send({
        token: reserved.token,
        notification: message,
        data: { kind },
        android: { priority: 'high', notification: { sound: 'default' } },
        apns: { payload: { aps: { sound: 'default' } } },
      });
      return { sent: true, reason: 'sent' };
    } catch (err) {
      if (INVALID_TOKEN_CODES.has(err?.code || err?.errorInfo?.code)) {
        await ref.update({ token: FieldValue.delete() }).catch(() => {});
      }
      logger.warn(`[🔔 PUSH] Gönderilemedi (${uid}, ${kind}): ${err.message}`);
      return { sent: false, reason: 'send_failed' };
    }
  }

  /** moves: [{ uid, name, tier, beforeScore, afterScore }] */
  async function notifyLeagueOvertakes(moves = []) {
    const db = getDb();
    if (!db) return;
    for (const move of moves) {
      const before = Number(move?.beforeScore);
      const after = Number(move?.afterScore);
      if (!move?.uid || !move.tier || !(after > before)) continue;
      try {
        const snap = await db.collection('users')
          .where('leagueTier', '==', move.tier)
          .where('leagueScore', '>=', before)
          .where('leagueScore', '<', after)
          .limit(OVERTAKE_LIMIT)
          .get();
        for (const doc of snap.docs) {
          const otherUid = doc.data()?.uid;
          if (!otherUid || otherUid === move.uid || isOnline(otherUid)) continue;
          await sendToUid(otherUid, 'league_overtaken', { name: move.name });
        }
      } catch (err) {
        logger.warn(`[🔔 PUSH] Lig bildirimi atlandı: ${err.message}`);
      }
    }
  }

  async function runDailySweep(nowMs = Date.now()) {
    const db = getDb();
    if (!db || sweepRunning) return;
    sweepRunning = true;
    try {
      const snap = await db.collection('push_tokens')
        .where('nextDailyAt', '<=', Timestamp.fromMillis(nowMs))
        .limit(SWEEP_BATCH)
        .get();
      for (const doc of snap.docs) {
        const data = doc.data() || {};
        const uid = doc.id;
        const next = nextDailyAtMs(nowMs, data.tzOffsetMin, uid);
        await doc.ref.update({
          nextDailyAt: Timestamp.fromMillis(next),
          dailyScheduled: true,
        });
        // İlk kayıtta yalnızca akşam saati planlanır.
        if (!data.dailyScheduled || !data.token) continue;
        if (nowMs - toMillis(data.updatedAt) < RECENTLY_ACTIVE_MS) continue;
        if (isOnline(uid)) continue;
        const { dayKey, weekday } = localParts(nowMs, data.tzOffsetMin);
        let kind = weekday === 1 ? 'league_week' : 'daily_gift';
        let vars = {};
        const userData = ownsCardSkin ? undefined : await loadUserData(uid);
        const login = pendingLoginReward(userData, nowMs);
        if (login) {
          kind = 'login_reward';
          vars = { day: login.day };
        }
        const campaign = activeCampaign(dayKey, weekday);
        // Seri tehlikedeyse (2. gün ve sonrası) giriş hatırlatması önce gelir.
        if (campaign && !(login && login.day >= 2)
          && !(await playerOwnsCardSkin(uid, campaign.skinId, userData))) {
          kind = campaign.kind;
          vars = {};
        }
        await sendToUid(uid, kind, vars, nowMs);
      }
    } catch (err) {
      logger.warn(`[🔔 PUSH] Günlük tarama hatası: ${err.message}`);
    } finally {
      sweepRunning = false;
    }
  }

  function start() {
    if (timer) return;
    setTimeout(() => runDailySweep().catch(() => {}), 60 * 1000).unref?.();
    timer = setInterval(() => runDailySweep().catch(() => {}), SWEEP_INTERVAL_MS);
    timer.unref?.();
  }

  return { sendToUid, notifyLeagueOvertakes, runDailySweep, start };
}

module.exports = {
  CAMPAIGNS,
  activeCampaign,
  MAX_PER_DAY,
  MESSAGES,
  buildMessage,
  canSend,
  createPushNotifier,
  isQuietHour,
  localParts,
  nextDailyAtMs,
};
