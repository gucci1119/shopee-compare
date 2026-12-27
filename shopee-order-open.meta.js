// ==UserScript==
// @name         【ポータル】Shopee注文をSNで直接開く
// @name:ja      【Shopee注文】🔗 注文番号から注文画面を開く
// @namespace    https://gucci1119.github.io/shopee-compare/
// @version      1.1.0
// @updateURL    https://gucci1119.github.io/shopee-compare/shopee-order-open.meta.js
// @downloadURL  https://gucci1119.github.io/shopee-compare/shopee-order-open.user.js
// @description  ポータルの注文番号のリンク（…/portal/sale/order#smdsn=<注文番号>）から、その注文の詳細ページへ進む。リンクの店と Chrome の店が違う時は、どの Chrome で開くかを画面の上に出す。読むだけで、注文は操作しない。
// @author       Shopee OS
// @include      /^https:\/\/(seller\.shopee\.[a-z.]+|banhang\.shopee\.vn)\/portal\/sale\/(order|return)/
// @grant        none
// @run-at       document-start
// ==/UserScript==
