/* One "opens – closes – remove" row of a weekly hours editor (opening hours, delivery hours,
   booking windows). On a phone the row is about 300px wide and two time fields at 16px (the
   iOS-zoom floor every touch screen gets, globals.css) plus "to" and the remove button did not
   fit: the row ran 6px past the screen and clipped the button. Below sm the fields share what is
   left and the button has a 44px tap area that takes no room; from sm up the row is as before. */

/** Added to each time field of a row. */
export const ROW_TIME_CLS = 'min-w-0 flex-1 sm:flex-none';

/** The row's remove (bin) button. */
export const ROW_REMOVE_CLS =
  'focus-ring ml-auto shrink-0 text-muted-foreground hover:text-danger max-sm:-my-3.5 max-sm:-mr-3.5 max-sm:p-3.5';
