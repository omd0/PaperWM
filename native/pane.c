#include <gmodule.h>
#include <meta/meta-external-constraint.h>

G_MODULE_EXPORT void
paperwm_pane_set_rect (MetaExternalConstraintInfo *info,
                      int x, int y, int width, int height)
{
  /* GJS exposes new_rect as a boxed copy, not the rectangle Mutter updates. */
  *info->new_rect = (MtkRectangle) { x, y, width, height };
}
