package build.zeros.android;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentValues;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Point;
import android.net.Uri;
import android.os.Bundle;
import android.provider.MediaStore;
import android.view.Gravity;
import android.view.View;
import android.widget.ImageView;
import android.widget.LinearLayout;
import java.io.IOException;
import java.io.OutputStream;

/**
 * Another app with two pictures that a held finger takes along. It is in Java, because in its own process it has nothing
 * but the tests' file, and Kotlin's library is in the file of the app.
 */
public final class OtherGallery extends Activity {
    private static final int[] COLORS = {0xFF2E5A8F, 0xFF735549};
    private static final int SIZE = 480;

    private final Uri[] pictures = new Uri[COLORS.length];

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER);
        for (int index = 0; index < COLORS.length; index++) {
            Bitmap bitmap = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888);
            bitmap.eraseColor(COLORS[index]);
            String name = "picture-" + index + ".png";
            pictures[index] = keep(bitmap, name);
            ImageView view = new ImageView(this);
            view.setImageBitmap(bitmap);
            view.setContentDescription(name);
            view.setPadding(16, 16, 16, 16);
            view.setOnLongClickListener(this::take);
            row.addView(view);
        }
        setContentView(row);
    }

    @Override
    protected void onDestroy() {
        for (Uri picture : pictures) getContentResolver().delete(picture, null, null);
        super.onDestroy();
    }

    private Uri keep(Bitmap bitmap, String name) {
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, "image/png");
        Uri picture = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
        try (OutputStream file = getContentResolver().openOutputStream(picture)) {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, file);
        } catch (IOException failure) {
            throw new IllegalStateException(failure);
        }
        return picture;
    }

    /** Both, as after choosing them. */
    private boolean take(View held) {
        ClipData clip = ClipData.newUri(getContentResolver(), "pictures", pictures[0]);
        clip.addItem(getContentResolver(), new ClipData.Item(pictures[1]));
        int flags = View.DRAG_FLAG_GLOBAL | View.DRAG_FLAG_GLOBAL_URI_READ;
        return held.startDragAndDrop(clip, new Shadow(held), null, flags);
    }

    private static final class Shadow extends View.DragShadowBuilder {
        Shadow(View held) {
            super(held);
        }

        @Override
        public void onProvideShadowMetrics(Point size, Point touch) {
            size.set(getView().getWidth() / 2, getView().getHeight() / 2);
            touch.set(size.x / 2, size.y / 2);
        }

        @Override
        public void onDrawShadow(Canvas canvas) {
            canvas.scale(0.5f, 0.5f);
            super.onDrawShadow(canvas);
        }
    }
}
